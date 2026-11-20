/**
 * bit's built-in agent definitions and handoff briefs, and the messages built from them.
 *
 * ## Definitions and briefs (A10 T2, T2b)
 *
 * An **agent definition** is what bit sends one kind of agent as its session's messages:
 * the opening, a later message's framing, the first message after a restart — one template
 * per moment the role has. A **handoff brief** is a message the app assembles at one fixed
 * moment and sends into a session that already has its definition. Both belong to a target:
 * a target's edit replaces bit's text on that target only, and a built-in nobody edited is
 * bit's text, with no stored row at all.
 *
 * ## No versions
 *
 * Every message is built from the text **as last saved** (the operator's decision, A10): an
 * edit applies from the next message bit sends, running goals included, with no history and
 * no per-session pinning. What this module versions is bit's own text, and only to tell an
 * edit that bit has shipped new text since it was made: a built-in's **revision** is a hash
 * of its text, computed, never bumped by hand ({@link definitionRevision}).
 *
 * ## Hidden this slice
 *
 * - **Challenger** (definition): no flow runs a challenger until goal-loop slice 4, so it has
 *   no text; it is here because a goal's settings may name it.
 * - **Quota probe** (definition): arrives with quotas, goal-loop slice 7.
 * - **Briefs whose moment does not exist yet**, each with the slice that brings its moment:
 *   planner notes, challenger stage brief, answer the planner's question (slice 4); next-
 *   worker handoff, handoff summary request (slice 5); resume after pause, pause wind-down
 *   request (slice 6); quota probe (slice 7). Only the planner round brief and the worker
 *   attempt brief are sent today.
 */
import {
  CHALLENGER_DEFINITION_ID,
  GOAL_AGENT_DEFINITION_ID,
  MAIN_AGENT_DEFINITION_ID,
  WORKER_DEFINITION_ID,
  type PromptBriefId,
  type PromptMoment,
  type PromptMoments,
  type PromptPartName,
  type PromptRole,
  type PromptTemplate,
} from "@bit/contracts";

import {
  GOAL_OPENING,
  GOAL_OPENING_SPEC,
  GOAL_RESUME,
  GOAL_RESUME_SPEC,
  goalOpeningValues,
  type GoalOpeningInput,
} from "./goalAgent";
import {
  IMPORTER_FOLLOW_UP,
  IMPORTER_FOLLOW_UP_SPEC,
  IMPORTER_OPENING,
  IMPORTER_OPENING_SPEC,
  IMPORTER_RESUME,
  IMPORTER_RESUME_SPEC,
  importerOpeningValues,
  type ImporterPromptInput,
} from "./importer";
import {
  MAIN_OPENING,
  MAIN_OPENING_SPEC,
  ROUND_BRIEF,
  ROUND_BRIEF_SPEC,
  mainOpeningValues,
  roundBriefValues,
  steerText,
  type RoundPromptInput,
} from "./round";
import { wrapBitMessage, type BitMessageKind } from "./tag";
import {
  hashText,
  neutraliseTag,
  render,
  type RenderValues,
  type TemplateSpec,
} from "./template";
import {
  WORKER_BRIEF,
  WORKER_BRIEF_SPEC,
  workerBriefValues,
  type WorkerBriefInput,
} from "./worker";

/** The importer's definition id, as a session row records it (`import_sessions.agent_id`). */
export const IMPORTER_DEFINITION_ID = "importer";

/** One moment of a definition: its tab, its spec, its tag and bit's text for it. */
export interface MomentSpec extends TemplateSpec {
  readonly moment: PromptMoment;
  /** Its tab's label (A10 T3). */
  readonly label: string;
  readonly kind: BitMessageKind;
  readonly builtIn: PromptTemplate;
}

/** One built-in agent definition. */
export interface DefinitionSpec {
  readonly id: string;
  readonly role: PromptRole;
  /** bit's one-line purpose, shown in lists and pickers. */
  readonly description: string;
  /** The moments its role has, in tab order. Empty for a role bit sends no text of its own. */
  readonly moments: readonly MomentSpec[];
  /**
   * Why Target settings › Agents does not list it yet, naming the slice that does — or
   * absent when it is listed. Hidden, never disabled: an edit that changes nothing is not
   * offered (the operator's rule).
   */
  readonly hiddenUntil?: string | undefined;
  /** What the editor says in place of tabs, for a definition with no moments. */
  readonly noMomentsNote?: string | undefined;
}

/** One built-in handoff brief. */
export interface BriefSpec extends TemplateSpec {
  readonly id: PromptBriefId;
  readonly name: string;
  readonly description: string;
  /** The fixed moment the app sends it (A10 T4's "Sent when"). */
  readonly sentWhen: string;
  /** "App → Worker". */
  readonly fromTo: string;
  /** Which role's session receives it. */
  readonly to: PromptRole;
  readonly kind: BitMessageKind;
  readonly builtIn: PromptTemplate;
}

export const BUILT_IN_DEFINITIONS: readonly DefinitionSpec[] = [
  {
    id: IMPORTER_DEFINITION_ID,
    role: "importer",
    description: "Reads a program's scope pages and drafts the target's scope.",
    moments: [
      {
        moment: "opening",
        label: "Opening",
        kind: "importer.opening",
        builtIn: IMPORTER_OPENING,
        ...IMPORTER_OPENING_SPEC,
      },
      {
        moment: "followUp",
        label: "Follow-up",
        kind: "importer.followUp",
        builtIn: IMPORTER_FOLLOW_UP,
        ...IMPORTER_FOLLOW_UP_SPEC,
      },
      {
        moment: "resume",
        label: "Resume after a restart",
        kind: "importer.resume",
        builtIn: IMPORTER_RESUME,
        ...IMPORTER_RESUME_SPEC,
      },
    ],
  },
  {
    id: GOAL_AGENT_DEFINITION_ID,
    role: "goal",
    description:
      "Talks with you about the goal and passes ideas to the planner.",
    moments: [
      {
        moment: "opening",
        label: "Opening",
        kind: "goal-agent.opening",
        builtIn: GOAL_OPENING,
        ...GOAL_OPENING_SPEC,
      },
      {
        moment: "resume",
        label: "Resume after a restart",
        kind: "goal-agent.resume",
        builtIn: GOAL_RESUME,
        ...GOAL_RESUME_SPEC,
      },
    ],
  },
  {
    id: MAIN_AGENT_DEFINITION_ID,
    role: "main",
    description:
      "Reads the briefing and every stage's drafts, closes the round and promotes its intents.",
    moments: [
      {
        moment: "opening",
        label: "Opening",
        kind: "planner-round",
        builtIn: MAIN_OPENING,
        ...MAIN_OPENING_SPEC,
      },
    ],
  },
  {
    id: CHALLENGER_DEFINITION_ID,
    role: "challenger",
    description:
      "Reads every earlier stage's drafts and drafts what they missed.",
    moments: [],
    // Goal-loop slice 4 runs the planner chain, and with it the challenger's text.
    hiddenUntil: "goal-loop slice 4",
  },
  {
    id: WORKER_DEFINITION_ID,
    role: "worker",
    description:
      "Runs one intent against the target and records what it observed.",
    moments: [],
    noMomentsNote:
      "bit sends a worker no opening of its own yet: what it is told is the Worker attempt brief. A worker's own text arrives with goal-loop slice 5.",
    // A row with nothing to edit configures nothing (goal port P2, settings-port plan §1.3):
    // the worker is listed once its Opening arrives, with goal-loop slice 5b. What a worker
    // is told today is the Worker attempt brief, on Briefs.
    hiddenUntil: "goal-loop slice 5b",
  },
];

export const BUILT_IN_BRIEFS: readonly BriefSpec[] = [
  {
    id: "planner-round",
    name: "Planner round brief",
    description:
      "What the app hands a round's first stage: the goal's whole record. Today the main agent is the only stage, so it follows the main agent's opening in the round's one message.",
    sentWhen: "A round starts",
    fromTo: "App → first stage",
    to: "main",
    kind: "planner-round",
    builtIn: ROUND_BRIEF,
    ...ROUND_BRIEF_SPEC,
  },
  {
    id: "worker-attempt",
    name: "Worker attempt brief",
    description: "What a worker is told when it claims an intent.",
    sentWhen: "A worker claims an intent",
    fromTo: "App → Worker",
    to: "worker",
    kind: "worker-attempt",
    builtIn: WORKER_BRIEF,
    ...WORKER_BRIEF_SPEC,
  },
];

/** A built-in definition by id, or `undefined`. */
export const builtInDefinition = (id: string): DefinitionSpec | undefined =>
  BUILT_IN_DEFINITIONS.find((definition) => definition.id === id);

/** A built-in brief by id, or `undefined`. */
export const builtInBrief = (id: string): BriefSpec | undefined =>
  BUILT_IN_BRIEFS.find((brief) => brief.id === id);

/** One moment of a definition, or `undefined` when its role has no such moment. */
export const momentOf = (
  definition: DefinitionSpec,
  moment: PromptMoment,
): MomentSpec | undefined =>
  definition.moments.find((spec) => spec.moment === moment);

/** bit's text for every moment of a definition, as the wire carries it. */
export const builtInMoments = (definition: DefinitionSpec): PromptMoments =>
  Object.fromEntries(
    definition.moments.map((spec) => [spec.moment, spec.builtIn]),
  ) as PromptMoments;

/**
 * The revision of bit's text for a definition: a hash of every moment's template.
 *
 * `salt` is the test seam that simulates bit shipping new text (`BIT_PROMPT_REVISION_SALT`
 * on the server): any non-empty salt changes every revision, so every edit reads
 * "bit's text changed since your edit". Empty in every real run.
 */
export const definitionRevision = (
  definition: DefinitionSpec,
  salt = "",
): string =>
  hashText(
    `${salt}${JSON.stringify(definition.moments.map((spec) => [spec.moment, spec.builtIn]))}`,
  );

/**
 * The revision of bit's text for **one part** of a definition — its description, or one
 * moment — so "bit's text changed since your edit" is tracked for the parts the operator
 * actually edited (slice 3, fix 1). `undefined` for a moment the definition does not have.
 */
export const partRevision = (
  definition: DefinitionSpec,
  part: PromptPartName,
  salt = "",
): string | undefined => {
  if (part === "description")
    return hashText(`${salt}description:${definition.description}`);
  const spec = momentOf(definition, part);
  return spec === undefined
    ? undefined
    : hashText(`${salt}${JSON.stringify(spec.builtIn)}`);
};

/** The revision of bit's text for a brief. See {@link definitionRevision}. */
export const briefRevision = (brief: BriefSpec, salt = ""): string =>
  hashText(`${salt}${JSON.stringify(brief.builtIn)}`);

/* ── The messages ─────────────────────────────────────────────────────────── */

const momentSpec = (definitionId: string, moment: PromptMoment): MomentSpec => {
  const definition = builtInDefinition(definitionId);
  const spec =
    definition === undefined ? undefined : momentOf(definition, moment);
  if (spec === undefined)
    throw new Error(`no built-in moment ${definitionId}.${moment}`);
  return spec;
};

const briefSpec = (id: PromptBriefId): BriefSpec => {
  const brief = builtInBrief(id);
  if (brief === undefined) throw new Error(`no built-in brief ${id}`);
  return brief;
};

const NO_VALUES: RenderValues = { variables: {}, blocks: {} };

/**
 * The importer's opening, as sent: `template` is the target's text for it (an edit, or
 * bit's). The operator's first message, when there is one, goes after the tag.
 */
export const importerOpeningMessage = (
  template: PromptTemplate,
  input: ImporterPromptInput,
): string =>
  wrapBitMessage({
    kind: "importer.opening",
    framing: render(
      template,
      momentSpec(IMPORTER_DEFINITION_ID, "opening"),
      importerOpeningValues(input),
    ),
    operatorMessage: input.message,
  });

/** A later message into an importer session: its framing, if any, then the operator's words. */
export const importerFollowUpMessage = (
  template: PromptTemplate,
  message: string,
): string =>
  wrapBitMessage({
    kind: "importer.followUp",
    framing: render(
      template,
      momentSpec(IMPORTER_DEFINITION_ID, "followUp"),
      NO_VALUES,
    ),
    operatorMessage: message,
  });

/**
 * The first message into an importer session this process resumed: the resume text, then
 * the operator's message after the tag — or, when the message is **bit's own** (a restart's
 * continuation note, `recovery/continuation.ts`), that note inside the tag below the resume
 * text, so a replay shows it as bit's and never as the operator's (goal port P2 review).
 */
export const importerResumeMessage = (
  template: PromptTemplate,
  message: string,
  from: "operator" | "bit" = "operator",
): string => {
  const framing = render(
    template,
    momentSpec(IMPORTER_DEFINITION_ID, "resume"),
    NO_VALUES,
  );
  return from === "bit"
    ? wrapBitMessage({
        kind: "importer.resume",
        framing:
          framing === ""
            ? neutraliseTag(message)
            : `${framing}\n\n${neutraliseTag(message)}`,
      })
    : wrapBitMessage({
        kind: "importer.resume",
        framing,
        operatorMessage: message,
      });
};

/** The goal agent's opening, with the operator's first message after the tag. */
export const goalOpeningMessage = (
  template: PromptTemplate,
  input: GoalOpeningInput & { readonly message: string },
): string =>
  wrapBitMessage({
    kind: "goal-agent.opening",
    framing: render(
      template,
      momentSpec(GOAL_AGENT_DEFINITION_ID, "opening"),
      goalOpeningValues(input),
    ),
    operatorMessage: input.message,
  });

/** The first message into a goal session this process resumed. */
export const goalResumeMessage = (
  template: PromptTemplate,
  message: string,
): string =>
  wrapBitMessage({
    kind: "goal-agent.resume",
    framing: render(
      template,
      momentSpec(GOAL_AGENT_DEFINITION_ID, "resume"),
      NO_VALUES,
    ),
    operatorMessage: message,
  });

/** A planner round's one message, and the two lengths that describe it. */
export interface RoundMessage {
  /** What is sent to the harness, once. */
  readonly prompt: string;
  /** The briefing's own length — the number `GOAL_BRIEFING_MAX_CHARS` bounds. */
  readonly briefingChars: number;
  /** The whole message's length. Always greater than {@link briefingChars}. */
  readonly promptChars: number;
}

/**
 * A planner round's message: the main agent's opening, then the planner round brief, in one
 * `planner-round` tag. Both lengths are measured on the string that is sent.
 */
export const roundMessage = (
  templates: {
    readonly opening: PromptTemplate;
    readonly brief: PromptTemplate;
  },
  input: RoundPromptInput,
): RoundMessage => {
  const opening = render(
    templates.opening,
    momentSpec(MAIN_AGENT_DEFINITION_ID, "opening"),
    mainOpeningValues(input),
  );
  const brief = render(
    templates.brief,
    briefSpec("planner-round"),
    roundBriefValues(input),
  );
  const prompt = wrapBitMessage({
    kind: "planner-round",
    framing: [opening, brief].filter((piece) => piece !== "").join("\n"),
  });
  return {
    prompt,
    briefingChars: input.briefing.length,
    promptChars: prompt.length,
  };
};

/** A round's message with bit's own text: what a target that edited neither sends. */
export const builtInRoundMessage = (input: RoundPromptInput): RoundMessage =>
  roundMessage({ opening: MAIN_OPENING, brief: ROUND_BRIEF }, input);

/**
 * How many characters bit's own framing adds to a round's briefing, for a given goal id,
 * budget and scope block: the message's length with an empty briefing. Derived, so a test
 * can assert the arithmetic rather than trust it.
 */
export const roundMessageOverhead = (
  input: Omit<RoundPromptInput, "briefing">,
): number => builtInRoundMessage({ ...input, briefing: "" }).promptChars;

/** A steer into a running round: bit's words and the goal agent's directive, in one tag. */
export const steerMessage = (directive: string): string =>
  // The directive is the goal agent's words: its tag spellings are made inert, as every
  // value inside a tag is (`neutraliseTag`).
  wrapBitMessage({
    kind: "planner-steer",
    framing: steerText(neutraliseTag(directive)),
  });

/** A worker's attempt brief, as sent. */
export const workerAttemptMessage = (
  template: PromptTemplate,
  input: WorkerBriefInput,
): string =>
  wrapBitMessage({
    kind: "worker-attempt",
    framing: render(
      template,
      briefSpec("worker-attempt"),
      workerBriefValues(input),
    ),
  });
