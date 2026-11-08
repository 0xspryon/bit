/**
 * A planner round's text: the main agent's opening, the planner round brief, and the steer
 * (formerly `apps/server/src/plan/roundPrompt.ts`, whose reasoning this keeps).
 *
 * ## One message, two pieces of text
 *
 * A round is prompted once and never again (`plan/planSupervisor.ts` never resubmits), so
 * its one message carries everything: the **main agent's opening** — who it is, what a
 * round does, how to work, the rules — and then the **planner round brief**, which hands it
 * the goal's record. A10 keeps them apart because they are edited apart: the definition is
 * the agent, the brief is what the app hands every round's first stage. Today the main agent
 * is the round's only stage, so the two go together, opening first, in one tagged message
 * (`planner-round`).
 *
 * ## The briefing is pasted in whole, and the ceiling bounds only it
 *
 * `briefing/goalBriefing.ts` renders the goal at 100% and refuses above
 * `GOAL_BRIEFING_MAX_CHARS`: **that ceiling bounds the briefing, not this message.** The
 * framing wraps it, so what the model receives is strictly larger; `PlanRoundStarted` carries
 * both lengths so the claim can be checked rather than inferred.
 *
 * ## Locked blocks
 *
 * - `output_format` — the disposition step. A round that adds intents and records no
 *   disposition leaves nobody able to tell whether it finished, so the step an operator can
 *   neither reword nor drop is the one the app reads the round's answer from.
 * - `scope` — the authorized testing scope, above any directive so a steer cannot read as
 *   permission to widen what may be tested. Absent when nothing is in scope.
 * - `directive` — the goal agent's instruction, when the round was opened to carry one out
 *   (decision 12). After the rules, before the record, so it cannot read as permission to
 *   ignore the budget, the anchoring rule or the disposition.
 */
import { block, text, type TemplateSpec } from "./template";

/** The first line of a steer, so a reader and a test can recognise one. */
export const STEER_PROMPT_MARKER = "A DIRECTIVE FROM THE GOAL AGENT";

export const MAIN_OPENING_SPEC: TemplateSpec = {
  variables: [
    {
      name: "round_intents_limit",
      required: true,
      description:
        "Intents per round: the most this round may create. add_intent refuses past it",
      mock: "5",
    },
    {
      name: "goal_id",
      required: false,
      description: "The goal's id",
      mock: "goal-01hzx3",
    },
  ],
  blocks: [
    {
      id: "output_format",
      label: "Output format · disposition",
      why: "Inserted by the app: the round's answer is its disposition, recorded with record_round_disposition. Text output is not parsed.",
    },
    {
      id: "scope",
      label: "Scope",
      why: "Scope block, inserted by the app and never truncated. Absent while nothing is in scope.",
    },
    {
      id: "directive",
      label: "The goal agent's directive",
      why: "Inserted by the app when the goal agent opened this round to carry out an instruction. Absent otherwise.",
    },
  ],
};

export const MAIN_OPENING = [
  text(`You are a planner round in bit, a security-testing tool. You are planning one goal:
{{ V.goal_id }}. One round is one bounded unit of planning work, and this is yours.

WHAT A ROUND DOES

Read the record below, decide what is worth investigating next, create intents for
those directions, and record what you concluded. You do not run anything: a worker
agent picks up each intent later and records observations under it. An intent is a
question a bounded test could speak to, not a task list and not a plan of work.

You may create at most {{ V.round_intents_limit }} intent(s) in this round. Fewer is a
legitimate answer and zero is a legitimate answer. The budget is a property of this
round and cannot be raised; add_intent tells you how many remain, and refuses once
they are spent.

HOW TO WORK

1. Read the briefing below. It is the complete record of this goal — every intent
   and every observation under it, with nothing omitted.
2. Call list_open_questions. The briefing's open questions and this tool's answer
   agree, but the tool reads the graph LIVE: a worker may have recorded something
   since the briefing was built, and it gives you the exact dimension addresses
   add_intent takes.
3. If you are going to suggest a harness or a model on an intent, call
   list_harnesses first so the suggestion names something real. Suggestions are
   advisory and omitting them is fine.
4. Create your intents with add_intent, anchoring each to the observation it came
   out of, or to nothing at all if it is a new top-level direction.`),
  block("output_format"),
  text(`
WHAT TO AVOID

Do not re-ask a question an intent already covers: list_open_questions shows which
dimensions already have work out, and add_intent refuses a second live intent on
one dimension naming what it collided with. Do not anchor an intent to another
intent — only a recorded observation may anchor one. Do not read 'negative' as
'safe': an outcome speaks to its own tested claim under the cases that were run.

IF YOUR TOOLS ARE NOT THERE

Your tools are registered with this session over MCP. If add_intent and
record_round_disposition are not in your tool list on this turn, the registration
has not reached you yet — it is a known timing fault in the harness, not something
you can fix and not something to work around. Say plainly that the planner tools
were not available and stop. Do not describe intents in prose instead: prose is not
a record, nobody will act on it, and a round that says so honestly is one an
operator can simply run again.
`),
  block("scope"),
  block("directive"),
];

/** The disposition step: the main agent's output format. */
export const ROUND_OUTPUT_FORMAT = `5. Call record_round_disposition exactly once, last. THIS IS NOT OPTIONAL. A round
   that adds intents and records no disposition leaves nobody able to tell whether
   you finished. Record it even if you added nothing — 'waiting' and
   'no_useful_next_action' are the answers for that, and they are answers.`;

/** The directive section, when a round was opened to carry out the goal agent's instruction. */
export const directiveBlock = (directive: string): string =>
  `${STEER_PROMPT_MARKER}

This round was opened to carry out an instruction from the goal's own agent,
which is the operator's conversation about this goal. It is not a replacement for
the work above: do what it asks, within the rules above, and record a disposition
as always. The instruction is:

${directive}
`;

export const ROUND_BRIEF_SPEC: TemplateSpec = {
  variables: [
    {
      name: "briefing",
      required: true,
      description:
        "The goal's whole record — every intent and observation, nothing omitted. Refused, not cut, over the ceiling",
      mock: "",
    },
  ],
  blocks: [],
};

export const ROUND_BRIEF = [
  text(`THE RECORD FOLLOWS. Everything below this line is the briefing.

----------------------------------------------------------------------

{{ V.briefing }}`),
];

/** What a round's message is built from. */
export interface RoundPromptInput {
  readonly goalId: string;
  readonly budget: number;
  readonly briefing: string;
  /** An instruction from the goal agent, when this round was opened to carry one out. */
  readonly directive?: string | undefined;
  /** The scope block (`renderScopeBlock`), or nothing when this target has none. */
  readonly scopeBlock?: string | undefined;
}

/** The main agent's opening values for one round. */
export const mainOpeningValues = (input: RoundPromptInput) => ({
  variables: {
    round_intents_limit: String(input.budget),
    goal_id: input.goalId,
  },
  blocks: {
    output_format: ROUND_OUTPUT_FORMAT,
    // The block owns the blank line after it, so its absence takes that line with it.
    scope: input.scopeBlock === undefined ? "" : `${input.scopeBlock}\n`,
    directive:
      input.directive === undefined ? "" : directiveBlock(input.directive),
  },
});

/** The round brief's values for one round. */
export const roundBriefValues = (
  input: Pick<RoundPromptInput, "briefing">,
) => ({
  variables: { briefing: input.briefing },
  blocks: {},
});

/**
 * The text a steer delivers into a round that is already running. Code, not a template:
 * no editor offers it this slice. The session already has the briefing, the budget and the
 * tool contracts from its opening; this says who is speaking and what still holds.
 */
export const steerText = (directive: string): string =>
  [
    STEER_PROMPT_MARKER,
    "",
    "This is the goal agent — the operator's conversation about the goal you are",
    "planning — speaking into the round you are already working. Everything you were",
    "told at the start of this round still holds: the same budget, the same anchoring",
    "rule, and record_round_disposition exactly once as the last thing you do.",
    "",
    "Take the instruction below into account in the planning you have left to do. If you",
    "have already added intents, they stand; do not try to withdraw them. If the",
    "instruction makes the rest of your plan wrong, say so in your disposition rationale.",
    "",
    directive,
  ].join("\n");
