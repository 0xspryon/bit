/** One item of each kind the Needs you page draws (round needsyou, A21). */
import type {
  ConstraintView,
  IntentAttemptView,
  NeedsYouAgentItem,
  NeedsYouConstraintItem,
  NeedsYouCriticalItem,
  NeedsYouPauseItem,
  NeedsYouRoundItem,
  NeedsYouIntentItem,
  NeedsYouPlannerItem,
} from "@bit/contracts";

import { AT, intentView, triageView } from "./fakeServer";

const attempt = (over: Partial<IntentAttemptView> = {}): IntentAttemptView => ({
  attemptId: "att_1",
  number: 1,
  status: "interrupted",
  chainIndex: 0,
  pill: { harness: null, model: "m-1", thinking: null },
  definitionId: "worker",
  harnessSessionId: null,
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

const promotion = {
  roundId: "rnd",
  draftId: null,
  note: null,
  approvalReason: "The goal asks for approval on every new intent.",
  approvalBy: "settings",
} as const;

const PROPOSED = intentView({
  intentId: "int_new",
  status: "proposed",
  question:
    "Can a member make themselves organiser? 1. Log in as Bob. 2. Send the change.",
  promotion,
});

export const APPROVAL: NeedsYouIntentItem = {
  key: "approval:int_new",
  kind: "approval",
  since: AT,
  subjectId: "int_new",
  goalId: "goal_1",
  intent: PROPOSED,
};

export const SIDE_QUEST: NeedsYouIntentItem = {
  ...APPROVAL,
  key: "side_quest:int_side",
  kind: "side_quest",
  subjectId: "int_side",
  intent: {
    ...PROPOSED,
    intentId: "int_side",
    question: "Does the export leak other tenants?",
    promotion: { ...promotion, approvalBy: "side_quest" },
  },
};

export const TRIAGE: NeedsYouIntentItem = {
  key: "triage_pending:tri_1",
  kind: "triage_pending",
  since: AT,
  subjectId: "tri_1",
  goalId: "goal_1",
  intent: intentView({
    intentId: "int_triage",
    triagePending: [
      triageView({
        triageId: "tri_1",
        intentId: "int_triage",
        cause: "triager_failed",
        reason: "It ended without a verdict.",
        testedClaim: "GET /view reflects the host.",
        requests: [{ caidoId: "6204", kind: "sent", whyNotReplayed: null }],
      }),
    ],
  }),
};

export const REPORT_FAILED: NeedsYouIntentItem = {
  key: "report_waiting:rep_1",
  kind: "report_waiting",
  since: AT,
  subjectId: "rep_1",
  goalId: "goal_1",
  intent: intentView({
    intentId: "int_report",
    reportsWaiting: [
      {
        reportId: "rep_1",
        goalId: "goal_1",
        intentId: "int_report",
        attemptId: "att_1",
        claim: "A customer runs script as staff.",
        stage: "review",
        failure: "Three runs of the reviewer ended without a verdict.",
        failureKind: "no_verdict",
        failedRuns: [],
        failedAt: AT,
        submittedAt: AT,
      },
    ],
  }),
};

export const OUTCOME_UNKNOWN: NeedsYouIntentItem = {
  key: "outcome_unknown:int_unknown",
  kind: "outcome_unknown",
  since: AT,
  subjectId: "int_unknown",
  goalId: "goal_1",
  intent: intentView({
    intentId: "int_unknown",
    question: "Does the coupon replay?",
    attemptList: [
      attempt(),
      attempt({ attemptId: "att_2", number: 2, status: "uncertain" }),
    ],
  }),
};

export const PAUSED: NeedsYouIntentItem = {
  key: "paused_for_you:int_paused",
  kind: "paused_for_you",
  since: AT,
  subjectId: "int_paused",
  goalId: "goal_1",
  intent: intentView({
    intentId: "int_paused",
    question: "Does the limiter reset?",
    attemptList: [attempt({ stop: { reason: null, at: AT, by: "operator" } })],
  }),
};

export const PLANNER_QUESTION: NeedsYouPlannerItem = {
  key: "planner_question:pq_1",
  kind: "planner_question",
  since: AT,
  goalId: "goal_1",
  question: {
    questionId: "pq_1",
    goalId: "goal_1",
    number: 1,
    question: "Will you restart the lab? It answers 404 to every path.",
    suggestedAnswers: ["Restarted", "End the goal"],
    why: "Every open intent needs this host.",
    intentIds: [],
    roundId: "rnd",
    roundNumber: 1,
    stage: 1,
    askedAt: AT,
    state: "open",
    answer: null,
    earlierAnswers: [],
  },
};

export const CRITICAL_MESSAGE: NeedsYouCriticalItem = {
  key: "critical_action:cra_1",
  kind: "critical_action",
  since: AT,
  goalId: "goal_1",
  worker: "Worker 2",
  intentQuestion: "Does the article reader check who owns a draft?",
  action: {
    actionId: "cra_1",
    kind: "message",
    goalId: "goal_1",
    goalSessionId: "gas_1",
    attemptId: "att_1",
    intentId: "int_critical",
    message: "Stop reading more articles.",
    why: "It has read 40 articles.",
    state: "pending",
    outcome: null,
    requestedAt: AT,
    settledAt: null,
  },
};

export const CRITICAL_STOP: NeedsYouCriticalItem = {
  ...CRITICAL_MESSAGE,
  key: "critical_action:cra_2",
  worker: "Worker 3",
  action: {
    ...CRITICAL_MESSAGE.action,
    actionId: "cra_2",
    kind: "stop",
    message: null,
  },
};

export const ROUND_STOPPED: NeedsYouRoundItem = {
  key: "round_stopped:rnd_7",
  kind: "round_stopped",
  since: AT,
  goalId: "goal_1",
  roundId: "rnd_7",
  roundNumber: 7,
  stopped: {
    stage: 1,
    kind: "main",
    by: "filter",
    words: "This content was flagged.",
    quote: null,
  },
  hasFallback: false,
};

export const GOAL_PAUSED: NeedsYouPauseItem = {
  key: "goal_paused:rnd_7",
  kind: "goal_paused",
  since: AT,
  goalId: "goal_1",
  pause: {
    at: AT,
    agent: "main",
    roundId: "rnd_7",
    roundNumber: 7,
    reason:
      "The shop's test login answers 401 since this morning. Put a working login in the facts, then resume.",
    constraint: {
      constraintId: "con_1",
      rule: "When the login stops working, pause the goal.",
    },
  },
};

export const AGENT_QUESTION: NeedsYouAgentItem = {
  key: "agent_question:toolu_1",
  kind: "agent_question",
  since: AT,
  questionId: "toolu_1",
  questions: ["Which account may I use?", "May I create a second one?"],
  goalId: "goal_1",
  goalSessionId: "gas_1",
  importerSessionId: null,
};

export const IMPORTER_QUESTION: NeedsYouAgentItem = {
  ...AGENT_QUESTION,
  key: "agent_question:toolu_2",
  questionId: "toolu_2",
  goalId: null,
  goalSessionId: null,
  importerSessionId: "ses_import",
};

const rule: ConstraintView = {
  id: "con_1",
  kind: "behavioural",
  status: "operator_review",
  rule: "Poll for five minutes after filing a ticket.",
  why: "Two workers gave up too early.",
  nodePath: "POST /api/tickets",
  proposer: null,
  evidence: [],
  remark: null,
  sentBy: "butler",
  duplicateOf: null,
  decidedBy: null,
  decidedAt: null,
  createdAt: AT,
  editedAt: null,
  blocked: [],
  runningReached: 0,
};

export const CONSTRAINT: NeedsYouConstraintItem = {
  key: "constraint:con_1",
  kind: "constraint",
  since: AT,
  constraint: rule,
};

export const DUPLICATE: NeedsYouConstraintItem = {
  ...CONSTRAINT,
  key: "constraint:con_2",
  constraint: {
    ...rule,
    id: "con_2",
    nodePath: null,
    duplicateOf: {
      id: "con_0",
      rule: "Wait five minutes.",
      nodePath: null,
      decidedBy: "butler",
      decidedAt: AT,
    },
  },
};
