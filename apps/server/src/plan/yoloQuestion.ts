/**
 * The goal agent's question whether to turn on YOLO mode (round yolo1), as the question dock
 * draws it: the agent's summary, **Turn on** or **Not yet**, or the operator's own words.
 *
 * Its own module for `plan/criticalQuestion.ts`'s reason: the goal conversation's replay and
 * the service that settles a request (`plan/yoloRequests.ts`) both build it.
 */
import type { PendingQuestion } from "@bit/contracts";
import { yoloAnswerMessage } from "@bit/prompts";

import type { StoredYoloRequest } from "../persistence/yoloStore";
import type { RunNarrationInput } from "../run/narration";

/** The one field's key: what an answer comes back under. */
export const YOLO_FIELD_KEY = "yolo_mode";

export const TURN_ON = "Turn on";
export const NOT_YET = "Not yet";

/** A request's question id is its own id (`yrq_…`), which no harness mints. */
export const isYoloRequestId = (questionId: string): boolean =>
  questionId.startsWith("yrq_");

/** One pending request as the dock's question, in its session. */
export const yoloQuestion = (input: {
  readonly request: StoredYoloRequest;
  /** The session's harness session now, or "" when it is not held. */
  readonly harnessSessionId: string;
}): PendingQuestion => ({
  questionId: input.request.requestId,
  harnessSessionId: input.harnessSessionId,
  fields: [
    {
      key: YOLO_FIELD_KEY,
      header: "YOLO mode",
      question: `Turn on YOLO mode for this goal?\n\n${input.request.summary}`,
      kind: "one",
      options: [
        {
          label: TURN_ON,
          description:
            "From the next round on nobody is asked: the agents decide what would wait for you, and Overview lists what they decided. You can turn it off at any time.",
        },
        {
          label: NOT_YET,
          description: "YOLO mode stays off. The goal agent is told.",
        },
      ],
      custom: true,
      required: true,
    },
  ],
  askedAt: input.request.requestedAt,
  answerability: "live",
  tag: "yolo",
  attemptId: null,
  roundId: null,
  goalId: input.request.goalId,
  goalSessionId: input.request.goalSessionId,
  importId: null,
});

/** One frame about a request on its session's narration: it is asked, or it is settled. */
export const yoloNarration = (
  request: StoredYoloRequest,
  harnessSessionId: string,
  detail: "asked" | "answered" | "dismissed" | "withdrawn",
): RunNarrationInput => ({
  targetId: request.targetId,
  subject: {
    _tag: "goal",
    goalId: request.goalId,
    goalSessionId: request.goalSessionId,
  },
  harnessSessionId,
  entry: {
    type: "bit.yolo_request",
    sequence: undefined,
    at: Date.now(),
    outcome: undefined,
    detail:
      detail === "asked"
        ? {
            _tag: "question",
            question: {
              questionId: request.requestId,
              fields: yoloQuestion({ request, harnessSessionId }).fields,
              askedAt: request.requestedAt,
              callId: undefined,
              tag: "yolo",
            },
          }
        : {
            _tag: "questionSettled",
            questionId: request.requestId,
            settled: detail,
          },
  },
});

/* ── What came of one ───────────────────────────────────────────────────────── */

export const RESTART_WITHDRAWN =
  "bit's server restarted before the operator answered";
export const SESSION_ENDED = "the operator ended this chat before answering";
export const GOAL_ENDED = "the goal ended before the operator answered";
export const SWITCHED_ON =
  "the operator turned YOLO mode on with the goal's switch meanwhile";

type Told = Parameters<typeof yoloAnswerMessage>[0];

/** What a settled request's agent is told, from its row. */
export const toldOf = (request: StoredYoloRequest): Told | undefined => {
  switch (request.state) {
    case "pending":
      return undefined;
    case "turned_on":
      return { outcome: "turned_on" };
    case "refused":
      return { outcome: "refused", because: request.outcome ?? "" };
    case "not_yet":
      return {
        outcome: "not_yet",
        operatorWords: request.outcome ?? undefined,
      };
    case "withdrawn":
      return {
        outcome: "withdrawn",
        because: request.outcome ?? RESTART_WITHDRAWN,
        on: request.outcome === SWITCHED_ON,
      };
  }
};

/**
 * What a resumed goal chat is told ahead of the operator's message: how each request it was
 * never told about came out, and the ids to mark once the message was accepted.
 */
export const untoldYoloNotice = (
  requests: readonly StoredYoloRequest[],
): { readonly text: string; readonly ids: readonly string[] } | undefined => {
  const last = requests.at(-1);
  const told = last === undefined ? undefined : toldOf(last);
  return told === undefined
    ? undefined
    : {
        // The newest alone: an earlier one says nothing that still holds.
        text: yoloAnswerMessage(told),
        ids: requests.map((request) => request.requestId),
      };
};
