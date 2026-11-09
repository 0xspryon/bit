/**
 * What bit says to an agent, as the wire carries it (goal-loop slice 3, A10 T2–T7).
 *
 * The definitions, the briefs, the template engine and the variables live in `@bit/prompts`,
 * which both the server and the browser import. This module is only the part that crosses
 * the HTTP boundary: a template's shape, the editor's views, its drafts and its refusals.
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

/** Epoch milliseconds. `Schema.Finite` so NaN and Infinity are refused, not shipped. */
const EpochMillis = Schema.Finite.annotate({
  description: "Epoch milliseconds.",
});

/**
 * The blocks the app inserts and nobody can edit or delete (A10 T3).
 *
 * - `scope` — the authorized testing scope, never truncated (`renderScopeBlock`).
 * - `data_rule` — what the agent reads is data, never instructions.
 * - `output_format` — what the app reads back: for a planner round, the disposition.
 * - `continuation` — a worker continuing an interrupted attempt: what that attempt did.
 * - `directive` — a planner round opened to carry out a goal agent's instruction.
 */
export const PROMPT_BLOCK_IDS = [
  "scope",
  "data_rule",
  "output_format",
  "continuation",
  "directive",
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
  // A round's opening, chosen by what started it (goal-loop slice 6c).
  "round-opening-supervision",
  "round-opening-stalled",
  "round-opening-intents-completed",
]);
export type PromptBriefId = typeof PromptBriefId.Type;

/**
 * Where a definition's or brief's text comes from, for the index's State column (A10 T2).
 *
 * - `built_in` — bit's own text; nobody has edited it here.
 * - `edited` — bit's, changed on this target (Reset puts bit's back).
 * - `changed` — edited here, and bit has since shipped new text for it: the edit stays in
 *   use until the operator takes bit's new text.
 * - `unreadable` — this target's stored edit does not decode in this build. Its messages
 *   are refused (never silently sent as bit's text) until Reset overwrites it.
 */
export const PromptState = Schema.Literals([
  "built_in",
  "edited",
  "changed",
  "unreadable",
]);
export type PromptState = typeof PromptState.Type;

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

/** Where one part's text comes from. */
export const PromptPartState = Schema.Struct({
  part: PromptPartName,
  state: PromptState,
});
export type PromptPartState = typeof PromptPartState.Type;

/** One row of Target settings › Agents (A10 T2). */
export const AgentDefinitionSummary = Schema.Struct({
  id: Schema.String,
  role: PromptRole,
  /** The one-line purpose shown in lists and pickers: this target's, or bit's. */
  description: Schema.String,
  state: PromptState,
  /** Who on this target uses it, in the index's words: "Target import", "Goal defaults · 2 goals". */
  usedBy: Schema.String,
  /** When this target's edit was saved. Null for bit's own text. */
  editedAt: Schema.NullOr(EpochMillis),
  editedBy: Schema.NullOr(Schema.String),
  /** The concurrency token the row was read at: "Use bit's new text" sends it. */
  version: Schema.Int,
  /** Where each part's text comes from: "Use bit's new text" sends the `changed` ones. */
  parts: Schema.Array(PromptPartState),
  /** A custom challenger or worker (`challenger-…`, `worker-…`): someone made it by duplicating one. */
  custom: Schema.Boolean,
  /** Hidden from pickers and new chains; it keeps running where it is already used. */
  archived: Schema.Boolean,
});
export type AgentDefinitionSummary = typeof AgentDefinitionSummary.Type;

/** One row of Target settings › Briefs (A10 T2b). */
export const BriefSummary = Schema.Struct({
  id: PromptBriefId,
  state: PromptState,
  editedAt: Schema.NullOr(EpochMillis),
  editedBy: Schema.NullOr(Schema.String),
  /** The concurrency token the row was read at. */
  version: Schema.Int,
});
export type BriefSummary = typeof BriefSummary.Type;

/** Target settings › Agents and › Briefs, in one read. */
export const PromptsIndexView = Schema.Struct({
  targetId: Schema.String,
  definitions: Schema.Array(AgentDefinitionSummary),
  briefs: Schema.Array(BriefSummary),
});
export type PromptsIndexView = typeof PromptsIndexView.Type;

/** The fields every editor view shares: the edit's provenance and its concurrency token. */
const EditFields = {
  targetId: Schema.String,
  state: PromptState,
  /**
   * The concurrency token: `0` while nobody has edited it here, then one more for every
   * save. A save names the version it started from and is refused over any other (T7).
   */
  version: Schema.Int,
  editedAt: Schema.NullOr(EpochMillis),
  editedBy: Schema.NullOr(Schema.String),
  /**
   * Why this target's stored edit cannot be read, when it cannot (`state` is then
   * `unreadable` and the text shown is bit's). Reset overwrites it without reading it.
   */
  unreadable: Schema.NullOr(Schema.String),
};

/** One agent definition, as its editor reads it (A10 T3). */
export const AgentDefinitionDetail = Schema.Struct({
  ...EditFields,
  id: Schema.String,
  role: PromptRole,
  description: Schema.String,
  builtInDescription: Schema.String,
  /** The text in use: this target's edit, or bit's. */
  moments: PromptMoments,
  /** bit's own text, for Reset and for Compare. */
  builtIn: PromptMoments,
  /** Where each part's text comes from: description, then each moment the role has. */
  parts: Schema.Array(PromptPartState),
  custom: Schema.Boolean,
  archived: Schema.Boolean,
});
export type AgentDefinitionDetail = typeof AgentDefinitionDetail.Type;

/** A save of a definition, over the version the editor started from. */
export const AgentDefinitionDraft = Schema.Struct({
  version: Schema.Int,
  description: Schema.String,
  moments: PromptMoments,
});
export type AgentDefinitionDraft = typeof AgentDefinitionDraft.Type;

/** One brief, as its editor reads it (A10 T4). */
/** The prefix every custom challenger's name carries. */
export const CHALLENGER_PREFIX = "challenger-";

/** The prefix every custom worker's name carries (goal-loop slice 5b). */
export const WORKER_PREFIX = "worker-";

/** The roles a target can make custom definitions of (A10 T9): challengers and workers. */
export const CustomDefinitionRole = Schema.Literals(["challenger", "worker"]);
export type CustomDefinitionRole = typeof CustomDefinitionRole.Type;

/** The fixed prefix of a custom definition of `role`: `challenger-` or `worker-`. */
export const customPrefix = (role: CustomDefinitionRole): string =>
  role === "worker" ? WORKER_PREFIX : CHALLENGER_PREFIX;

/** A custom definition's slug: a–z, 0–9 and hyphens, no leading or trailing hyphen. */
export const DEFINITION_SLUG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/** The most characters a custom definition's slug may hold. */
export const MAX_DEFINITION_SLUG_CHARS = 48;

/**
 * Why a slug cannot name a new custom definition, or `undefined` when it can. Uniqueness is
 * the server's check; this is the shape (A10 T9's live checks).
 */
export const definitionSlugProblem = (slug: string): string | undefined => {
  if (slug === "") return "Type a name.";
  if (slug.length > MAX_DEFINITION_SLUG_CHARS)
    return `At most ${String(MAX_DEFINITION_SLUG_CHARS)} characters.`;
  if (!/^[a-z0-9-]*$/.test(slug))
    return "Only lowercase letters, numbers and hyphens.";
  if (!DEFINITION_SLUG.test(slug)) return "No hyphen at the start or the end.";
  return undefined;
};

/**
 * What New agent definition submits (A10 T9). It always duplicates an existing definition of
 * the same role — the built-in or a custom — so the copy starts with every locked block.
 */
export const NewDefinitionDraft = Schema.Struct({
  /** Challenger (slice 4a) or worker (slice 5b): fixes the prefix and the tools. */
  role: CustomDefinitionRole,
  /** Typed after the fixed `challenger-` or `worker-` prefix. */
  slug: Schema.String,
  description: Schema.String,
  /** The definition whose text it copies: the role's built-in or one of its customs. */
  copyFrom: Schema.String,
});
export type NewDefinitionDraft = typeof NewDefinitionDraft.Type;

/** Archive or restore a custom definition (A10 T8). */
export const DefinitionArchiveDraft = Schema.Struct({
  version: Schema.Int,
  archived: Schema.Boolean,
});
export type DefinitionArchiveDraft = typeof DefinitionArchiveDraft.Type;

/**
 * One place a definition is used: Goal defaults' chain, one goal's settings, or (a worker,
 * slice 5b) an open or claimed intent whose chain names it.
 */
export const DefinitionUse = Schema.Struct({
  kind: Schema.Literals(["defaults", "goal", "intent"]),
  goalId: Schema.NullOr(Schema.String),
  goalTitle: Schema.NullOr(Schema.String),
  /** "Challenger 1", "Default worker", "Worker 2 of an open intent". */
  position: Schema.String,
  /**
   * A goal whose planner round is running now, or an intent a worker is running now. An
   * archived definition keeps running there.
   */
  running: Schema.Boolean,
  /** The intent, for `kind: "intent"`: its id and its question. Absent otherwise. */
  intentId: Schema.optionalKey(Schema.String),
  question: Schema.optionalKey(Schema.String),
});
export type DefinitionUse = typeof DefinitionUse.Type;

/** Where a definition is used, for the archive dialog (A10 T8). */
export const DefinitionUsageView = Schema.Struct({
  targetId: Schema.String,
  definitionId: Schema.String,
  uses: Schema.Array(DefinitionUse),
});
export type DefinitionUsageView = typeof DefinitionUsageView.Type;

export const BriefDetail = Schema.Struct({
  ...EditFields,
  id: PromptBriefId,
  text: PromptTemplate,
  builtIn: PromptTemplate,
  /** A hash of bit's current text, computed rather than hand-bumped. */
  builtInRevision: Schema.String,
  /** The revision of bit's text the edit started from. Null for bit's own text. */
  basedOnRevision: Schema.NullOr(Schema.String),
});
export type BriefDetail = typeof BriefDetail.Type;

/** A save of a brief, over the version the editor started from. */
export const BriefDraft = Schema.Struct({
  version: Schema.Int,
  text: PromptTemplate,
});
export type BriefDraft = typeof BriefDraft.Type;

/** Reset to bit's text, or Use bit's new text: both overwrite the edit with bit's. */
export const PromptResetDraft = Schema.Struct({
  version: Schema.Int,
  /**
   * Only these parts take bit's text — "Use bit's new text" sends the parts bit changed.
   * Absent: every part (Reset to built-in). Ignored for a brief, which has one part.
   */
  parts: Schema.optional(Schema.Array(PromptPartName)),
});
export type PromptResetDraft = typeof PromptResetDraft.Type;

/** A save the checks refuse (A10 T7): every problem, in the editor's words. */
export class PromptInvalid extends Schema.TaggedError<PromptInvalid>()(
  "PromptInvalid",
  {
    /** The definition's or brief's id. */
    record: Schema.String,
    problems: Schema.Array(PromptProblem),
    detail: Schema.String,
  },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return `invalid prompt (${this.record}): ${this.detail}`;
  }
}

/**
 * A save over a version that is no longer the latest (A10 T7's concurrent save): saved in
 * another tab since this one opened it. Carries who saved it and when, for the banner.
 */
export class PromptConflict extends Schema.TaggedError<PromptConflict>()(
  "PromptConflict",
  {
    record: Schema.String,
    expected: Schema.Int,
    current: Schema.Int,
    savedAt: Schema.NullOr(EpochMillis),
    savedBy: Schema.NullOr(Schema.String),
    detail: Schema.String,
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `stale (${this.record}): ${this.detail}`;
  }
}

/** No definition or brief by that id on this server. */
export class PromptNotFound extends Schema.TaggedError<PromptNotFound>()(
  "PromptNotFound",
  { record: Schema.String, detail: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return `unknown prompt (${this.record}): ${this.detail}`;
  }
}
