/**
 * What bit says to the agents that may pause a goal (round savepause1): a round's main agent,
 * its fallback and its butler. When `pause_goal` is right and when it is not, the tool's own
 * words, and what a round reads before it decides: the pauses the operator has ended, and the
 * attempts a constraint ended.
 *
 * Browser-safe.
 */
import { GOAL_PAUSER_WORDS, type GoalPauser } from "@bit/contracts";

import { briefingTime } from "./channels";
import { quotedEnd } from "./quote";

/* ── When to pause ─────────────────────────────────────────────────────────── */

/** The two cases and what is none of them, for both rules and the tool's description. */
const PAUSE_CASES = `- A constraint says to. It names a case in which the goal is to be paused, and the record
  shows that this case has come up. Give the constraint's id in constraint_id.
- Nothing left in this goal can go on without the operator: the lab expired, the login no
  longer works, or a tool that every remaining test needs is down.`;

const AFTER_A_RESUME = `When you are told that the goal was paused and resumed, the operator has seen to it. What was
recorded before the Resume no longer shows the problem. Pause again only when something
recorded after it shows that the problem is still there.`;

/** The main agent's rule, and its fallback's. */
export const MAIN_PAUSE_RULE = `PAUSING THE GOAL

pause_goal(reason, constraint_id) stops the whole goal until the operator resumes it: its
workers wrap up, and no round and no worker starts. It ends the round in place of
record_round_disposition: call one of the two, last. Pause in two cases only:
${PAUSE_CASES}
Do not pause:
- for one blocked intent while other work is left. Plan the other work.
- for a question. Ask it with ask_operator, and carry on.
- because nothing new came to mind. That is no_useful_next_action.
- because you would rather not do the work. A pause is never a way to decline it.
${AFTER_A_RESUME}
`;

/** The butler's rule. */
export const BUTLER_PAUSE_RULE = `PAUSING THE GOAL

pause_goal(reason, constraint_id) stops the whole goal until the operator resumes it: its
workers wrap up, and no round and no worker starts. It also ends this round: the
challengers and the main agent do not run. Pause in two cases only:
${PAUSE_CASES}
Do not pause for one worker or one intent that is blocked while others can go on, for a
note, or for a question. Most rounds need no pause. When you are not sure, leave it: the
main agent runs after you and can pause the goal too.
${AFTER_A_RESUME}
`;

/* ── The tool ──────────────────────────────────────────────────────────────── */

const PAUSE_GOAL_HEAD = [
  "Pause this goal until the operator resumes it. When this round is over, its workers wrap",
  "up, and no round and no worker starts until the operator has read your reason and resumed",
  "the goal. Two cases only:",
  "",
  "- A constraint says to pause the goal in a case, and the record shows that this case has",
  "  come up. Give its id in constraint_id.",
  "- Nothing left in this goal can go on without the operator: the lab expired, the login no",
  "  longer works, or a tool that every remaining test needs is down.",
  "",
  "Not for one blocked intent while other work is left, not for a question, not because",
  "nothing new came to mind, and never because you would rather not do the work.",
  "",
];

export const PAUSE_GOAL_DESCRIPTION = [
  ...PAUSE_GOAL_HEAD,
  "It ends the round in place of record_round_disposition: call one of the two, once, as the",
  "last thing you do.",
].join("\n");

export const BUTLER_PAUSE_GOAL_DESCRIPTION = [
  ...PAUSE_GOAL_HEAD,
  "It ends the round: no challenger and no main agent runs after you. Call it once, as the",
  "last thing you do.",
].join("\n");

export const PAUSE_REASON_PARAMETER =
  "For the operator, who reads it in a list: first what they need to do before they resume the goal, then what is wrong and what shows it. Two or three sentences.";

export const PAUSE_CONSTRAINT_PARAMETER =
  "The id of the approved constraint that says to pause, as your briefing or read_constraints prints it. Leave it out when no constraint asks for the pause.";

/** What an agent is answered once its pause is recorded. */
export const PAUSE_RECORDED_NOTE =
  "Recorded. The goal pauses when this round is over. Nothing more is asked of you: end your turn.";
export const PAUSE_HELD_NOTE =
  "Recorded. Another agent looks at this round once you are done, and the goal pauses after that. Nothing more is asked of you: end your turn.";

/* ── What a round reads first ──────────────────────────────────────────────── */

/** A pause the operator ended, as "what changed" lists it. */
export interface ToldPause {
  readonly pausedAt: number;
  readonly resumedAt: number;
  readonly by:
    | "operator"
    | {
        readonly agent: GoalPauser;
        /** The round's number in the goal; 0 when it is not known. */
        readonly round: number;
        readonly reason: string;
        readonly constraint: {
          readonly constraintId: string;
          readonly rule: string;
        } | null;
      };
}

/** An attempt a constraint ended, as "what changed" lists it. */
export interface ToldConstraintStop {
  readonly attemptId: string;
  readonly intentId: string;
  readonly constraintId: string;
  readonly rule: string;
  readonly reason: string;
  /** It ended before the operator last resumed the goal. */
  readonly beforeResume: boolean;
}

/** How many attempts a constraint ended are listed at most: the most recent ones. */
export const CONSTRAINT_STOPS_LIST_MAX = 20;

/** Who paused it, with their round: bit is no agent of one, and pauses after it. */
const pauserWords = (
  by: Exclude<ToldPause["by"], "operator">,
  round: string,
): string =>
  `${GOAL_PAUSER_WORDS[by.agent]}${by.round > 0 ? `${by.agent === "bit" ? ", after" : " of"} ${round} ${String(by.round)}${by.agent === "bit" ? "," : ""}` : ""}`;

const pauseLine = (pause: ToldPause): string => {
  const { by } = pause;
  const resumed = `The operator resumed it at ${briefingTime(pause.resumedAt)}.`;
  if (by === "operator")
    return `- ${briefingTime(pause.pausedAt)}: the operator paused it. ${resumed}`;
  return `- ${briefingTime(pause.pausedAt)}: ${pauserWords(by, "round")} paused it, saying ${quotedEnd(by.reason)}${by.constraint === null ? "" : ` It named constraint ${by.constraint.constraintId}: ${quotedEnd(by.constraint.rule)}`} ${resumed}`;
};

/** bit's own name stays small, at the start of a sentence too. */
const startUpper = (words: string): string =>
  /^bit\b/u.test(words)
    ? words
    : words.charAt(0).toUpperCase() + words.slice(1);

/** The pause a goal is in now, as its goal agent's task says it. */
export const goalPausedWords = (by: ToldPause["by"]): string =>
  `${
    by === "operator"
      ? "The operator paused this goal."
      : `${startUpper(pauserWords(by, "planner round"))} paused this goal, saying ${quotedEnd(by.reason)}${by.constraint === null ? "" : ` It named constraint ${by.constraint.constraintId}: ${quotedEnd(by.constraint.rule)}`}`
  } No round and no worker starts until the operator resumes it on the goal's page.`;

/**
 * The pauses the operator has ended and the attempts a constraint ended, for "what changed"
 * and for the butler's inbox. Nothing when there was neither: a section that says "none"
 * every round would teach its reader to skip it.
 */
export const pausesAndStopsLines = (
  told: {
    readonly pauses?: readonly ToldPause[] | undefined;
    readonly constraintStops?: readonly ToldConstraintStop[] | undefined;
    readonly lastResumedAt?: number | undefined;
  },
  /** What a section's heading starts with. */
  heading = "",
): readonly string[] => {
  const pauses = told.pauses ?? [];
  const stops = told.constraintStops ?? [];
  const earlier = Math.max(0, stops.length - CONSTRAINT_STOPS_LIST_MAX);
  return [
    ...(pauses.length === 0
      ? told.lastResumedAt === undefined
        ? []
        : [
            "",
            `${heading}The goal was paused and resumed before the previous round`,
            `- The last Resume was at ${briefingTime(told.lastResumedAt)}. What was recorded before it no longer shows the problem.`,
          ]
      : [
          "",
          `${heading}The goal was paused and resumed (${String(pauses.length)})`,
          ...pauses.map(pauseLine),
          ...(pauses.some((pause) => pause.by !== "operator")
            ? [
                "The operator has seen to it. What was recorded before the Resume no longer shows the problem: look at what stands now.",
              ]
            : []),
        ]),
    ...(stops.length === 0
      ? []
      : [
          "",
          `${heading}Attempts a constraint ended (${String(stops.length)})`,
          ...(earlier === 0
            ? []
            : [
                `- … ${String(earlier)} earlier ${earlier === 1 ? "one is" : "ones are"} not listed here.`,
              ]),
          ...stops
            .slice(earlier)
            .map(
              (stop) =>
                `- ${stop.attemptId} (intent ${stop.intentId})${stop.beforeResume ? ", before the goal was resumed" : ""}: ${stop.constraintId} says ${quotedEnd(stop.rule)} Its worker said ${quotedEnd(stop.reason)}`,
            ),
        ]),
  ];
};
