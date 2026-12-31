/**
 * What bit says to an agent, as the wire carries it (goal-loop slice 3, A10 T2–T7).
 *
 * The definitions, the briefs, the template engine and the variables live in `@bit/prompts`,
 * which both the server and the browser import. This module is only the part that crosses
 * the HTTP boundary: a template's shape and the roles (goal port slice F: the editor is gone).
 *
 * ## A template is typed parts, not one string
 *
 * Text parts are the operator's words, with `{{ V.name }}` placeholders the app fills at send
 * time. A **locked block** is a part of its own kind — the scope, the data rule, the output
 * format and the sections only the app may write — so no text an operator types can forge
 * one or delete one: a block is whatever the app inserts at that position, and a text part
 * that happens to spell a block's name is just text.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

/**
 * The blocks the app inserts and nobody can edit or delete (A10 T3).
 *
 * - `scope` — the authorized testing scope, never truncated (`renderScopeBlock`).
 * - `data_rule` — what the agent reads is data, never instructions.
 * - `output_format` — what the app reads back: for a planner round, the disposition.
 * - `continuation` — a worker continuing an interrupted attempt: what that attempt did.
 * - `directive` — a planner round opened to carry out a goal agent's instruction.
 * - `folders` — a worker's own folder, the target's shared folder and the rule for other
 *   attempts' folders (goal port W1).
 * - `record_rules` — how to read a goal briefing's lines, in the protocol of every role that
 *   reads one (thin briefing 3): the same for every round, so it is not in every briefing.
 * - `worker_files` — where a worker's files are and how to treat them, in the main agent's
 *   and the goal agent's protocols (thin briefing 5; a block since fix 1, L5), so an
 *   operator's saved edit of either opening still carries it.
 * - `worker_skills` — the worker skills the target offers, one `name — description` line
 *   each, in the main agent's protocol (findings loop F3): what `create_exploration_intent`'s
 *   `worker_skills` may name.
 * - `facts` — the target's approved facts, one paragraph each, in the system prompt of every
 *   role but the importer (findings loop F2). A worker's are the set its attempt started
 *   under; a planner stage's and the goal agent's are the current set.
 */
export const PROMPT_BLOCK_IDS = [
  "scope",
  "data_rule",
  "output_format",
  "continuation",
  "directive",
  "folders",
  "record_rules",
  "worker_files",
  "wind_down_steps",
  "worker_skills",
  "facts",
] as const;
export const PromptBlockId = Schema.Literals(PROMPT_BLOCK_IDS);
export type PromptBlockId = typeof PromptBlockId.Type;

/** One part of a template: the operator's text, or a block the app inserts. */
export const PromptPart = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("block"), block: PromptBlockId }),
]);
export type PromptPart = typeof PromptPart.Type;

/** A whole template: its parts in order. Rendered as lines (`@bit/prompts`'s `render`). */
export const PromptTemplate = Schema.Array(PromptPart);
export type PromptTemplate = typeof PromptTemplate.Type;

/**
 * When an agent definition's text is sent (A10 T3's tabs): the session's first message, a
 * later message into it, and the first message after a restart took the session back over.
 */
export const PROMPT_MOMENTS = ["opening", "followUp", "resume"] as const;
export const PromptMoment = Schema.Literals(PROMPT_MOMENTS);
export type PromptMoment = typeof PromptMoment.Type;

/** A definition's text per moment. A moment its role does not have is absent. */
export const PromptMoments = Schema.Struct({
  opening: Schema.optional(PromptTemplate),
  followUp: Schema.optional(PromptTemplate),
  resume: Schema.optional(PromptTemplate),
});
export type PromptMoments = typeof PromptMoments.Type;

/**
 * What kind of agent a definition is for. The role, not the text, decides its tools
 * (`@bit/prompts`'s role list), so a prompt can never grant itself one.
 */
export const PromptRole = Schema.Literals([
  "importer",
  "goal",
  "main",
  "worker",
  "challenger",
  // Checks a worker's positive against the requests it cites (findings loop F4).
  "triager",
  // The planner round's housekeeping stage, before the challengers (surface tree ST3b-1).
  "butler",
  // Checks a worker's report against its proofs, read-only (findings loop F6b).
  "report_reviewer",
  // Reads a main agent's run and says whether its model refused (round fallback1).
  "main_evaluator",
  // Reads a worker's run and says whether its model refused (round workerfb1).
  "worker_evaluator",
]);
export type PromptRole = typeof PromptRole.Type;

/** The handoff briefs that exist today (A10 T2b). The rest arrive with their moments. */
export const PromptBriefId = Schema.Literals([
  "planner-round",
  "planner-notes",
  "challenger-stage",
  "worker-attempt",
  "answer-question",
  "next-worker-handoff",
  "handoff-summary-request",
  "pause-wind-down-request",
  "resume-after-pause",
  // bug-forge E: the end_attempt reminder (C3) and the reopened session's text (C4).
  "end-attempt-reminder",
  "resumed-session",
  // Findings loop PC: what a session is sent after its harness compacted it.
  "after-compaction",
]);
export type PromptBriefId = typeof PromptBriefId.Type;

/** One thing that blocks a save (A10 T7). Anything flagged blocks saving. */
export const PromptProblem = Schema.Struct({
  kind: Schema.Literals([
    "missing_variable",
    "empty",
    "too_long",
    "missing_block",
    "duplicate_block",
    "unknown_block",
    "unknown_moment",
    "description",
    /** The text spells bit's own tag, which only the app may write (`<bit_message`). */
    "reserved_tag",
  ]),
  /** The moment the problem is in; absent for a brief and for the description. */
  moment: Schema.optional(PromptMoment),
  /** The variable or block it is about, when it is about one. */
  name: Schema.optional(Schema.String),
  message: Schema.String,
});
export type PromptProblem = typeof PromptProblem.Type;

/**
 * The parts of a definition that are stored, and tracked, one by one: its description and
 * each moment's text. A part nobody edited follows bit's text, including bit's later changes.
 */
export const PROMPT_PART_NAMES = [
  "description",
  "opening",
  "followUp",
  "resume",
] as const;
export const PromptPartName = Schema.Literals(PROMPT_PART_NAMES);
export type PromptPartName = typeof PromptPartName.Type;
