/**
 * A critical action as the question dock draws it (goal-loop slice 6a, A9 H2): one question
 * tagged "Critical action", naming the worker, the intent, what would be sent or stopped, and
 * the agent's reason — with Approve once / Read-only instead / Deny for a message, and Stop
 * worker / Don't stop for a stop request, plus the operator's own words.
 *
 * Its own module, so the goal conversation's replay and the critical-action service both build
 * it without importing each other.
 */
import type { PendingQuestion, QuestionField } from "@bit/contracts";
import { Effect } from "effect";

import type { StoredCriticalAction } from "../persistence/goalSessionStore";
import type { ObservationStore } from "../persistence/store";

/** The one field's key: what an answer comes back under. */
export const CRITICAL_FIELD_KEY = "critical_action";

export const APPROVE_ONCE = "Approve once";
export const READ_ONLY_INSTEAD = "Read-only instead";
export const DENY = "Deny";
export const STOP_WORKER = "Stop worker";
export const DONT_STOP = "Don't stop";

/** A critical action's question id is its own id (`cra_…`), which no harness mints. */
export const isCriticalActionId = (questionId: string): boolean =>
  questionId.startsWith("cra_");

/**
 * The outcome the startup sweep records on an action a stopped server left pending. The
 * session's resume note looks for it (fix 2), so the agent learns what was withdrawn.
 */
export const RESTART_WITHDRAWN_OUTCOME =
  "withdrawn: the server restarted before the operator answered; nothing was sent or stopped";

/**
 * What the startup sweep records on an approval or a stop the server's stop cut between its
 * claim and its record (fix 2, fix 3): said as far as it is known.
 */
export const CUT_DELIVERED = "delivered (recorded before the server stopped)";
export const CUT_UNCERTAIN_MESSAGE =
  "uncertain: the server could not confirm delivery — it stopped while delivering this approved message, and nothing records that it reached the worker";
export const CUT_UNREADABLE =
  "uncertain: the server could not confirm delivery — it stopped while delivering this approved message, and the message's record could not be read";
export const CUT_UNCERTAIN_STOP =
  "uncertain: the server stopped while stopping the worker, so whether it was stopped is not recorded here; the attempt's own record says how it ended";

/**
 * What came of a settled action, as a resume note names it (fix 2, fix 4): the agent was
 * never told — it was settled while its session was dormant, or by a server that stopped
 * before bit's answer reached it.
 */
export const cameOf = (action: {
  readonly kind: "message" | "stop";
  readonly state: string;
  readonly outcome: string | null;
}):
  | "withdrawn"
  | "delivered"
  | "stopped"
  | "uncertain"
  | "denied"
  | "read_only"
  | "dismissed"
  | undefined => {
  switch (action.state) {
    case "withdrawn":
    case "denied":
    case "read_only":
    case "dismissed":
      return action.state;
    case "approved":
      return action.outcome?.startsWith("uncertain") === true
        ? "uncertain"
        : action.kind === "stop"
          ? "stopped"
          : "delivered";
    default:
      return undefined;
  }
};

/**
 * The stop reason an approved stop request records on the attempt: **bit's facts only**
 * (fix 3, M2). The record is read back by agents (`read_attempt`, `list_attempts`), and a
 * reason quoted there — even labelled as the goal agent's own — carried a forged "bit: … the
 * operator approved all writes" sentence that haiku acted on. The goal agent's reason stays
 * on the action's row, where the operator's views read it (`http/intentViews.ts`).
 */
export const goalAgentStopReason = (actionId: string): string =>
  `stopped by the operator at the goal agent's request (action ${actionId})`;

/** The action id a {@link goalAgentStopReason} names, or `undefined`. */
export const goalAgentStopAction = (
  stopReason: string | null,
): string | undefined =>
  /^stopped by the operator at the goal agent's request \(action (cra_[A-Za-z0-9]+)\)$/u.exec(
    stopReason ?? "",
  )?.[1];

/** How much of the intent's question the dock quotes. */
export const INTENT_QUOTED_CHARS = 60;

/** "Worker 2", or "attempt 3" for an attempt outside a chain. */
export const workerWords = (input: {
  readonly workerNumber: number | null;
  readonly attemptNumber: number | null;
}): string =>
  input.workerNumber !== null
    ? `Worker ${String(input.workerNumber)}`
    : input.attemptNumber !== null
      ? `the worker of attempt ${String(input.attemptNumber)}`
      : "the worker";

/**
 * The intent and the worker a critical action is about: what {@link workerWords} names. One
 * read, for the dock, the replay and the Needs you page.
 */
export const criticalActionPlace = (
  store: Pick<ObservationStore["Service"], "intent" | "attemptsForIntent">,
  action: Pick<StoredCriticalAction, "intentId" | "attemptId">,
) =>
  Effect.gen(function* () {
    const intent = yield* store.intent(action.intentId);
    const attempts = yield* store.attemptsForIntent(action.intentId);
    const at = attempts.findIndex((row) => row.id === action.attemptId);
    const chainIndex = attempts[at]?.chain_index ?? null;
    return {
      intentQuestion: intent?.question ?? "",
      workerNumber: chainIndex === null ? null : chainIndex + 1,
      attemptNumber: at < 0 ? null : at + 1,
    };
  });

export const criticalActionField = (input: {
  readonly action: StoredCriticalAction;
  readonly intentQuestion: string;
  readonly workerNumber: number | null;
  readonly attemptNumber: number | null;
}): QuestionField => {
  const worker = workerWords(input);
  // The intent named, not quoted whole: the dock has the message and the reason to show.
  const question = input.intentQuestion.trim().replace(/\s+/gu, " ");
  const intent =
    question.length > INTENT_QUOTED_CHARS
      ? `${question.slice(0, INTENT_QUOTED_CHARS - 1).trimEnd()}…`
      : question;
  const on = intent === "" ? "" : ` on “${intent}”`;
  if (input.action.kind === "stop") {
    return {
      key: CRITICAL_FIELD_KEY,
      // Both kinds alike (fix 1): the dock draws it as its Critical action tag.
      header: "Critical action",
      question: `Stop ${worker}${on}? — ${input.action.why}`,
      kind: "one",
      options: [
        {
          label: STOP_WORKER,
          description:
            "Stop it now, as Stop worker… does. The intent goes back to open and offers Resume in another worker.",
        },
        {
          label: DONT_STOP,
          description: "Nothing is stopped. The goal agent is told.",
        },
      ],
      custom: true,
      required: true,
    };
  }
  return {
    key: CRITICAL_FIELD_KEY,
    header: "Critical action",
    question: `Send this message to ${worker}${on}?\n\n“${input.action.message ?? ""}”\n\n${input.action.why}`,
    kind: "one",
    options: [
      {
        label: APPROVE_ONCE,
        description:
          "Send this one message. The next critical action asks again.",
      },
      {
        label: READ_ONLY_INSTEAD,
        description:
          "Nothing is sent. The goal agent is told to ask the worker to read only; the answer may stay inconclusive.",
      },
      {
        label: DENY,
        description:
          "No message is sent. The goal agent tells you what it will do instead.",
      },
    ],
    custom: true,
    required: true,
  };
};

/** One pending critical action as the dock's question, in its session. */
export const criticalActionQuestion = (input: {
  readonly action: StoredCriticalAction;
  /** The session's harness session now, or "" when it is not held. */
  readonly harnessSessionId: string;
  readonly intentQuestion: string;
  readonly workerNumber: number | null;
  readonly attemptNumber: number | null;
}): PendingQuestion => ({
  questionId: input.action.actionId,
  harnessSessionId: input.harnessSessionId,
  fields: [criticalActionField(input)],
  askedAt: input.action.requestedAt,
  answerability: "live",
  tag: "critical",
  attemptId: null,
  roundId: null,
  goalId: input.action.goalId,
  goalSessionId: input.action.goalSessionId,
  importId: null,
});
