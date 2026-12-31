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
 * - **Quota probe** (definition): arrives with quotas, goal-loop slice 7.
 * - **Briefs whose moment does not exist yet**, each with the slice that brings its moment:
 *   resume after pause, pause wind-down request (slice 6); quota probe (slice 7). Sent
 *   today: the planner round brief, the planner notes (inside every stage's briefing while a
 *   note is unresolved, slice 4b), the challenger stage brief, the worker attempt brief,
 *   answer the planner's question (Overview's Answer, slice 4b), and the worker chain's
 *   next-worker handoff and handoff summary request (slice 5a).
 *
 * ## Custom challengers and workers (goal-loop slices 4a, 5b)
 *
 * A target may duplicate a challenger into a custom one named `challenger-<slug>`, and a
 * worker into `worker-<slug>` (A10 T9). A custom has its role's built-in moments, variables
 * and locked blocks — only its description and its text are its own — so
 * {@link customDefinitionSpec} builds its spec from the built-in's. Its tools are its role's
 * (`roles.ts`), never anything its text says.
 */
import {
  BUTLER_DEFINITION_ID,
  CHALLENGER_DEFINITION_ID,
  GOAL_AGENT_DEFINITION_ID,
  MAIN_AGENT_DEFINITION_ID,
  MAIN_EVALUATOR_DEFINITION_ID,
  WORKER_EVALUATOR_DEFINITION_ID,
  REPORT_REVIEWER_DEFINITION_ID,
  TRIAGER_DEFINITION_ID,
  WORKER_DEFINITION_ID,
  type PromptBriefId,
  type PromptMoment,
  type PromptMoments,
  type PromptPartName,
  type PromptRole,
  type PromptTemplate,
  type StageKind,
} from "@bit/contracts";

import { BUTLER_DESCRIPTION, REPORT_REVIEWER_DESCRIPTION } from "./agents";
import {
  GOAL_OPENING,
  GOAL_OPENING_SPEC,
  GOAL_RESUME,
  GOAL_RESUME_SPEC,
  GOAL_REOPEN_TEXT,
  goalOpeningValues,
  goalRunningText,
  type GoalRunningState,
  type GoalSessionDeparture,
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
  BUTLER_OPENING,
  BUTLER_OPENING_SPEC,
  butlerOpeningValues,
  CHALLENGER_OPENING,
  CHALLENGER_OPENING_SPEC,
  CHALLENGER_STAGE_BRIEF,
  CHALLENGER_STAGE_BRIEF_SPEC,
  MAIN_OPENING,
  MAIN_OPENING_SPEC,
  ROUND_BRIEF,
  ROUND_BRIEF_SPEC,
  BUTLER_UNFINISHED_LINE,
  ROUND_OPENINGS,
  ROUND_START_REASONS,
  ROUND_OPENING_SPEC,
  renderWhatChanged,
  roundOpeningValues,
  type RoundOpeningInput,
  type RoundOpeningKind,
  challengerOpeningValues,
  challengerStageBriefValues,
  mainOpeningValues,
  roundBriefValues,
  steerText,
  fitDrafts,
  type ChallengerPromptInput,
  type RoundPromptInput,
  type StageDrafts,
} from "./round";
import {
  FALLBACK_OPENING,
  mainAgentRunSection,
  type MainAgentRun,
} from "./fallback";
import { MAIN_EVALUATOR_DESCRIPTION } from "./mainEvaluator";
import { WORKER_EVALUATOR_DESCRIPTION } from "./workerEvaluator";
import {
  ANSWER_QUESTION_BRIEF,
  ANSWER_QUESTION_BRIEF_SPEC,
  PLANNER_NOTES_BRIEF,
  PLANNER_NOTES_BRIEF_SPEC,
  answerQuestionValues,
  plannerNotesValues,
  plannerNotesWaiting,
  type AnswerQuestionInput,
  type PlannerNoteLine,
} from "./channels";
import {
  OPERATOR_MESSAGE_FOLLOWS,
  wrapBitMessage,
  type BitMessageKind,
} from "./tag";
import { TASK_TEXT_MAX_CHARS } from "./task";
import {
  AFTER_COMPACTION_BRIEF,
  AFTER_COMPACTION_SPEC,
  afterCompactionHeader,
  handOffRequest,
  pendingReportLine,
  sessionStateText,
  type SessionState,
} from "./sessionState";
import {
  hashText,
  neutraliseTag,
  render,
  type RenderValues,
  type TemplateSpec,
} from "./template";
import {
  HANDOFF_BRIEF,
  HANDOFF_BRIEF_SPEC,
  RESUME_AFTER_PAUSE_BRIEF,
  RESUME_AFTER_PAUSE_SPEC,
  SUMMARY_REQUEST_BRIEF,
  SUMMARY_REQUEST_SPEC,
  WORKER_BRIEF,
  WORKER_BRIEF_SPEC,
  WORKER_OPENING,
  WORKER_OPENING_SPEC,
  WIND_DOWN_REQUEST_BRIEF,
  WIND_DOWN_REQUEST_SPEC,
  attemptSteerText,
  attemptStopText,
  END_ATTEMPT_REMINDER_BRIEF,
  END_ATTEMPT_REMINDER_SPEC,
  RESUMED_SESSION_BRIEF,
  RESUMED_SESSION_SPEC,
  resumedSessionHeader,
  resumedSessionValues,
  type ResumedSessionInput,
  goalAgentMessageText,
  OPERATOR_WORKER_MESSAGE_TEXT,
  handoffBriefValues,
  resumeAfterPauseValues,
  summaryRequestValues,
  windDownRequestValues,
  workerBriefValues,
  type HandoffBriefInput,
  type ResumeAfterPauseInput,
  type SummaryRequestInput,
  type WindDownRequestInput,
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

/**
 * Who receives a brief, as Target settings › Briefs groups them (A10 B1): planner rounds,
 * the worker chain, the goal chat, and Pause.
 */
export const BRIEF_GROUPS = [
  { id: "planner", label: "Planner rounds", to: "planner" },
  { id: "worker", label: "Worker chain", to: "workers" },
  { id: "goal", label: "Goal chat", to: "goal agent" },
  { id: "pause", label: "Pause", to: "workers, planner" },
] as const;

export type BriefGroup = (typeof BRIEF_GROUPS)[number]["id"];

/** One built-in handoff brief: one **moment** bit sends a message at (A10 B1). */
export interface BriefSpec extends TemplateSpec {
  readonly id: PromptBriefId;
  /** Its label, as the design names it: "Next-worker handoff". */
  readonly name: string;
  readonly description: string;
  readonly group: BriefGroup;
  /** The fixed moment the app sends it (A10 B1's "Sent when …"). */
  readonly sentWhen: string;
  /** "bit → next worker". */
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
    moments: [
      {
        moment: "opening",
        label: "Opening",
        kind: "planner-challenger",
        builtIn: CHALLENGER_OPENING,
        ...CHALLENGER_OPENING_SPEC,
      },
    ],
  },
  {
    id: WORKER_DEFINITION_ID,
    role: "worker",
    description:
      "Runs one intent against the target and records what it observed.",
    // Its opening is its approach (goal-loop slice 5b): sent first, then the Worker attempt
    // brief — or the Next-worker handoff when it continues an intent's chain — in one tag.
    moments: [
      {
        moment: "opening",
        label: "Opening",
        kind: "worker-attempt",
        builtIn: WORKER_OPENING,
        ...WORKER_OPENING_SPEC,
      },
    ],
  },
  {
    id: TRIAGER_DEFINITION_ID,
    role: "triager",
    description:
      "Checks a worker's positive against the proxy requests it cites, and answers valid, dismissed or couldn't check.",
    // Its rules are bit's own (`triager.ts`), in its system prompt after its file's body;
    // the one message it is sent is the claim itself. Nothing of it is a template.
    moments: [],
    noMomentsNote:
      "bit sends a triager one message: the claim, the cases it was tested under and the proxy requests it cites. Its rules are bit's own.",
  },
  {
    id: REPORT_REVIEWER_DEFINITION_ID,
    role: "report_reviewer",
    description: REPORT_REVIEWER_DESCRIPTION,
    // Its rules are bit's own (`reportReview.ts`), in its system prompt after its file's
    // body; the one message it is sent names the report and its proofs.
    moments: [],
    noMomentsNote:
      "bit sends a report reviewer one message: the report's claim, impact, limitations and marker results, and the files — report.md and the proofs — it copied into the reviewer's folder. Its rules are bit's own.",
  },
  {
    id: MAIN_EVALUATOR_DEFINITION_ID,
    role: "main_evaluator",
    description: MAIN_EVALUATOR_DESCRIPTION,
    // Its rules are bit's own (`mainEvaluator.ts`), in its system prompt after its file's
    // body; the one message it is sent is the transcript it reads.
    moments: [],
    noMomentsNote:
      "bit sends a main agent evaluator one message: the whole transcript of the main agent it looks at, from what bit sent that agent to its last word. Its rules are bit's own.",
  },
  {
    id: WORKER_EVALUATOR_DEFINITION_ID,
    role: "worker_evaluator",
    description: WORKER_EVALUATOR_DESCRIPTION,
    // As the main agent evaluator's: bit's own rules (`workerEvaluator.ts`), one message.
    moments: [],
    noMomentsNote:
      "bit sends a worker evaluator one message: the whole transcript of the worker it looks at, from what bit sent that worker to its last word. Its rules are bit's own.",
  },
  {
    id: BUTLER_DEFINITION_ID,
    role: "butler",
    description: BUTLER_DESCRIPTION,
    moments: [
      {
        moment: "opening",
        label: "Opening",
        kind: "planner-butler",
        builtIn: BUTLER_OPENING,
        ...BUTLER_OPENING_SPEC,
      },
    ],
  },
];

export const BUILT_IN_BRIEFS: readonly BriefSpec[] = [
  {
    id: "planner-round",
    name: "Planner round brief",
    group: "planner",
    description:
      "What the app hands a round's first stage: the goal's whole record, after that stage's definition opening in its one message.",
    sentWhen: "A round starts",
    fromTo: "bit → the round's first stage",
    to: "main",
    kind: "planner-round",
    builtIn: ROUND_BRIEF,
    ...ROUND_BRIEF_SPEC,
  },
  {
    id: "planner-notes",
    name: "Planner notes",
    group: "planner",
    description:
      "The operator's notes to the planner, inside every stage's briefing while any note is unresolved: each with its id, text, the chat it came from and when it was sent.",
    sentWhen: "A round's briefing is built while any note is unresolved",
    fromTo: "bit → every stage",
    to: "main",
    kind: "planner-round",
    builtIn: PLANNER_NOTES_BRIEF,
    ...PLANNER_NOTES_BRIEF_SPEC,
  },
  {
    id: "challenger-stage",
    name: "Challenger stage brief",
    group: "planner",
    description:
      "What every later stage of a round is handed: the same briefing plus every earlier stage's drafts and suggestions. The main agent, last, gets all of it.",
    sentWhen:
      "Each stage after a round's first starts: the brief plus earlier stages' drafts and addenda",
    fromTo: "bit → each later stage",
    to: "challenger",
    kind: "planner-challenger",
    builtIn: CHALLENGER_STAGE_BRIEF,
    ...CHALLENGER_STAGE_BRIEF_SPEC,
  },
  {
    id: "worker-attempt",
    name: "Worker attempt brief",
    group: "worker",
    description: "What a worker is told when it claims an intent.",
    sentWhen: "A worker claims an intent",
    fromTo: "bit → worker",
    to: "worker",
    kind: "worker-attempt",
    builtIn: WORKER_BRIEF,
    ...WORKER_BRIEF_SPEC,
  },
  {
    id: "answer-question",
    name: "Answer the planner's question",
    group: "goal",
    description:
      "What the goal agent is sent when you click Answer on a planner question: the question, so it can work the answer out with you, confirm it, and record it with answer_planner_question.",
    sentWhen: "You click Answer on a planner question on Overview",
    // V2(slice 6): "App → new goal-agent session" once a goal has several sessions; until
    // then it goes into the goal's current conversation.
    fromTo: "bit → goal agent",
    to: "goal",
    kind: "answer-question",
    builtIn: ANSWER_QUESTION_BRIEF,
    ...ANSWER_QUESTION_BRIEF_SPEC,
  },
  {
    id: "next-worker-handoff",
    name: "Next-worker handoff",
    group: "worker",
    description:
      "What the next worker on an intent is told about the attempt before it: how it ended, its handoff summary and its last requests.",
    sentWhen:
      "An attempt ends without a positive result and the intent has another worker, or you resume a stopped attempt in another worker",
    fromTo: "bit → next worker",
    to: "worker",
    kind: "worker-handoff",
    builtIn: HANDOFF_BRIEF,
    ...HANDOFF_BRIEF_SPEC,
  },
  {
    id: "handoff-summary-request",
    name: "Handoff summary request",
    group: "worker",
    description:
      "Asks the finishing worker, in its own session, for a summary the next worker continues from.",
    sentWhen:
      "An attempt ends without a positive result and the intent has another worker. Skipped when the attempt failed or was stopped: the next worker reads its transcript instead",
    fromTo: "bit → finishing worker",
    to: "worker",
    kind: "handoff-summary-request",
    builtIn: SUMMARY_REQUEST_BRIEF,
    ...SUMMARY_REQUEST_SPEC,
  },
  {
    id: "pause-wind-down-request",
    name: "Pause wind-down request",
    group: "pause",
    description:
      "Asks every running worker, and a planner round's running stage, to wrap up: record what it has not recorded, then answer with a handoff summary (a worker) or a note of what it recorded (a stage). The session is stopped when the time is up.",
    sentWhen:
      "You pause or end the goal, mark it complete, or the planner records it Met or Not met, while an agent of it is running",
    fromTo: "bit → running workers, planner",
    to: "worker",
    kind: "wind-down-request",
    builtIn: WIND_DOWN_REQUEST_BRIEF,
    ...WIND_DOWN_REQUEST_SPEC,
  },
  {
    id: "resume-after-pause",
    name: "Resume after pause",
    group: "pause",
    description:
      "What a new attempt on an intent the pause held is told when it starts a session of its own: how the attempt before it ended, its handoff summary and last requests, and that it can read every earlier attempt. A Resume that reopens the paused attempt's own session sends Resume in the same session instead.",
    sentWhen:
      "You resume a paused goal and an intent whose work the pause held starts again",
    fromTo: "bit → the new attempt",
    to: "worker",
    kind: "worker-resume",
    builtIn: RESUME_AFTER_PAUSE_BRIEF,
    ...RESUME_AFTER_PAUSE_SPEC,
  },
  {
    id: "resumed-session",
    name: "Resume in the same session",
    group: "pause",
    description:
      "What a reopened session is told when Resume reopens the paused attempt's own session (same harness instance and worker): that it now works as a new attempt, that the target may have changed, to re-read its task and re-check its state, and that a call cut off by the stop may or may not have landed. bit writes its first line — the attempt the session now works as — before the file's text, whatever the file says: it is where that attempt's part of the conversation begins.",
    sentWhen:
      "You resume a paused goal, or Resume an attempt, and bit reopens the cut-off attempt's own harness session",
    fromTo: "bit → the reopened session",
    to: "worker",
    kind: "worker-session-resume",
    builtIn: RESUMED_SESSION_BRIEF,
    ...RESUMED_SESSION_SPEC,
  },
  {
    id: "after-compaction",
    name: "After a compaction",
    group: "worker",
    description:
      "What a session is sent after its harness compacted the conversation: what bit holds for it, in bit's exact words, in case the summary reworded or dropped it — a worker's intent with its markers and how it ends, the contested observations, a wind-down in progress; a goal agent's current facts. Sent once per compaction, and only while the goal's \"Re-send state after a compaction\" is on. bit writes its first line before the file's text, and the request to hand off after the goal's number of compactions after it, whatever the file says.",
    sentWhen:
      "A harness compacts a worker's or a goal agent's session, once per compaction",
    fromTo: "bit → the compacted session",
    to: "worker",
    kind: "after-compaction",
    builtIn: AFTER_COMPACTION_BRIEF,
    ...AFTER_COMPACTION_SPEC,
  },
  {
    id: "end-attempt-reminder",
    name: "end_attempt reminder",
    group: "worker",
    description:
      "Sent once to a worker whose turn ended without end_attempt: end the attempt now, with a verdict, a reason and a handoff summary. A worker that still does not call it settles as before.",
    sentWhen: "A worker's turn ends without end_attempt, once per attempt",
    fromTo: "bit → worker",
    to: "worker",
    kind: "end-attempt-reminder",
    builtIn: END_ATTEMPT_REMINDER_BRIEF,
    ...END_ATTEMPT_REMINDER_SPEC,
  },
];

/** The roles a target can make custom definitions of (A10 T9), each with its built-in. */
export const CUSTOM_ROLES = {
  challenger: CHALLENGER_DEFINITION_ID,
  worker: WORKER_DEFINITION_ID,
} as const;

/** A role that can have customs. */
export type CustomRole = keyof typeof CUSTOM_ROLES;

/** Whether a definition id names a custom challenger rather than a built-in. */
export const isCustomChallengerId = (id: string): boolean =>
  id.startsWith(`${CHALLENGER_DEFINITION_ID}-`) &&
  id.length > CHALLENGER_DEFINITION_ID.length + 1;

/** Whether a definition id names a custom worker (`worker-…`) rather than the built-in. */
export const isCustomWorkerId = (id: string): boolean =>
  id.startsWith(`${WORKER_DEFINITION_ID}-`) &&
  id.length > WORKER_DEFINITION_ID.length + 1;

/** The role a custom definition id names by its prefix, or `undefined` for any other id. */
export const customRoleOf = (id: string): CustomRole | undefined =>
  isCustomChallengerId(id)
    ? "challenger"
    : isCustomWorkerId(id)
      ? "worker"
      : undefined;

/**
 * A custom definition's spec: its role's built-in moments, variables and blocks, under its
 * own id and description. Its stored opening replaces bit's text in full.
 */
export const customDefinitionSpec = (
  role: CustomRole,
  id: string,
  description: string,
): DefinitionSpec => {
  const base = builtInDefinition(CUSTOM_ROLES[role]);
  if (base === undefined) throw new Error(`bit defines no ${role}`);
  return { ...base, id, description };
};

/** A custom challenger's spec. See {@link customDefinitionSpec}. */
export const customChallengerSpec = (
  id: string,
  description: string,
): DefinitionSpec => customDefinitionSpec("challenger", id, description);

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
  openingWith(
    "importer.opening",
    render(
      template,
      momentSpec(IMPORTER_DEFINITION_ID, "opening"),
      importerOpeningValues(input),
    ),
    input.message,
    input.fromBit === true ? "bit" : "operator",
  );

/**
 * An opening's tag, with the message after it as the operator's words — or, when the
 * message is **bit's own** (a restart's continuation that had to open a fresh session,
 * because the earlier one could not be resumed), that note inside the tag below the framing,
 * neutralised, so a replay draws it as bit's and never as the operator's (goal port P4, L2).
 */
const openingWith = (
  kind: BitMessageKind,
  framing: string,
  message: string | undefined,
  from: "operator" | "bit",
): string =>
  from === "bit" && message !== undefined
    ? wrapBitMessage({
        kind,
        framing:
          framing === ""
            ? neutraliseTag(message)
            : `${framing}\n\n${neutraliseTag(message)}`,
      })
    : wrapBitMessage({ kind, framing, operatorMessage: message });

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

/**
 * The goal agent's opening, with the operator's first message after the tag — or bit's own
 * note inside it, as {@link importerOpeningMessage} does — or, with no `message`, the opening
 * alone (a message of bit's follows it: Answer's brief, slice 4b).
 */
export const goalOpeningMessage = (
  template: PromptTemplate,
  input: GoalOpeningInput & { readonly message?: string | undefined },
  from: "operator" | "bit" = "operator",
): string =>
  openingWith(
    "goal-agent.opening",
    render(
      template,
      momentSpec(GOAL_AGENT_DEFINITION_ID, "opening"),
      goalOpeningValues(input),
    ),
    input.message,
    from,
  );

/**
 * The goal agent's role protocol, rendered for one goal (goal port slice F): bit's goal
 * opening, which goes into the session's system prompt after the persona. Untagged.
 */
export const goalProtocolText = (
  template: PromptTemplate,
  input: GoalOpeningInput,
): string =>
  render(
    template,
    momentSpec(GOAL_AGENT_DEFINITION_ID, "opening"),
    goalOpeningValues(input),
  );

/**
 * A new goal-agent session's first message (goal port slice F): the trigger pointing at
 * `bit_read_task` in bit's tag, then the operator's words — or bit's own note inside the tag,
 * as {@link goalOpeningMessage} does — or, with no `message`, the trigger alone.
 */
export const goalTaskReadyMessage = (
  message?: string,
  from: "operator" | "bit" = "operator",
): string =>
  openingWith(
    "goal-agent.opening",
    "Your task is ready. Read it with bit_read_task before you act: what it returns is your task.",
    message,
    from,
  );

/**
 * The first message into a goal session this process resumed: the resume text, then the
 * operator's message after the tag — or bit's own note (a restart's continuation) inside the
 * tag, as {@link importerResumeMessage} does (goal port P3) — or, with no `message`, the
 * resume text alone (a message of bit's follows it: Answer's brief, slice 4b).
 */
export const goalResumeMessage = (
  template: PromptTemplate,
  message?: string,
  from: "operator" | "bit" = "operator",
  /**
   * The critical actions of this session settled without the agent being told (slice 6a,
   * fix 2 to 4), one line each in bit's own words: settled while it was dormant, or by a
   * server that stopped before bit's answer reached it.
   */
  settledByRestart: readonly RestartSettledCriticalAction[] = [],
  /**
   * Why the session went when it was **not** a restart, and what bit's record shows running
   * (goal port slice F, P8 review F1). Absent: a restart, framed by `template`.
   */
  reopen?: {
    readonly departure: GoalSessionDeparture;
    readonly running: GoalRunningState;
  },
): string => {
  const framing = [
    reopen === undefined
      ? render(
          template,
          momentSpec(GOAL_AGENT_DEFINITION_ID, "resume"),
          NO_VALUES,
        )
      : `${GOAL_REOPEN_TEXT[reopen.departure]}\n\n${goalRunningText(reopen.running)}`,
    ...(settledByRestart.length === 0
      ? []
      : [
          "",
          "While you were away, bit settled these critical actions of yours:",
          ...settledByRestart.map((action) => {
            const what = `your ${action.kind === "stop" ? "request to stop the worker of" : "critical message to the worker of"} attempt ${neutraliseTag(action.attemptId)}`;
            const nothing = action.kind === "stop" ? "stopped" : "sent";
            const came = {
              withdrawn: `withdrawn before the operator answered, nothing was ${nothing}; ask again if you still need it`,
              delivered: "approved by the operator and delivered",
              stopped: "approved by the operator, and the worker was stopped",
              denied: `not approved by the operator, nothing was ${nothing}`,
              read_only:
                "the operator chose read-only instead, nothing was sent; ask the worker for a read only",
              dismissed: `put away by the operator without an answer, nothing was ${nothing}`,
              // Never "ask again" for an uncertain one (fix 4, L2): it may have happened.
              uncertain:
                action.kind === "stop"
                  ? "approved by the operator, but bit could not confirm the worker was stopped: read its attempt first, and do not ask again without the operator"
                  : "approved by the operator, but bit could not confirm delivery: it may have reached the worker. Check with the worker first, and do not send it again without asking the operator",
            }[action.came];
            return `- ${neutraliseTag(action.actionId)}: ${what} — ${came}.`;
          }),
        ]),
    "",
    // A resumed session holds a new grant, so its task is unread again (goal port slice F).
    "Read your task with bit_read_task before you act: bit refuses your bit tools that write until you have.",
  ].join("\n");
  return from === "bit" && message !== undefined
    ? wrapBitMessage({
        kind: "goal-agent.resume",
        framing:
          framing === ""
            ? neutraliseTag(message)
            : `${framing}\n\n${neutraliseTag(message)}`,
      })
    : wrapBitMessage({
        kind: "goal-agent.resume",
        framing,
        operatorMessage: message,
      });
};

/** A critical action the restart settled, as the resume note names it. */
export interface RestartSettledCriticalAction {
  readonly actionId: string;
  readonly kind: "message" | "stop";
  readonly attemptId: string;
  readonly came:
    | "withdrawn"
    | "delivered"
    | "stopped"
    | "uncertain"
    | "denied"
    | "read_only"
    | "dismissed";
}

/** A planner stage's one message, and the two lengths that describe it. */
export interface RoundMessage {
  /** What is sent to the harness, once. */
  readonly prompt: string;
  /** The briefing's own length — the number `GOAL_BRIEFING_MAX_CHARS` bounds. */
  readonly briefingChars: number;
  /** The whole message's length. Always greater than {@link briefingChars}. */
  readonly promptChars: number;
  /**
   * The two halves, rendered and untagged (goal port slice F): the opening is the stage's
   * role protocol, which goes into its system prompt; the brief is the briefing
   * `bit_read_task` hands it. Absent where only the whole message was built.
   */
  readonly opening?: string;
  readonly brief?: string;
}

/**
 * A planner round's message when the main agent is its only stage: the main agent's opening,
 * then the planner round brief, in one `planner-round` tag. Both lengths are measured on the
 * string that is sent.
 */
export const roundMessage = (
  templates: {
    readonly opening: PromptTemplate;
    readonly brief: PromptTemplate;
  },
  input: RoundPromptInput,
): RoundMessage =>
  stageMessage(templates, {
    role: "main",
    first: true,
    round: input,
    drafts: "",
  });

/**
 * What a stage's task keeps free beside its brief for the rest of the task — the goal, the
 * round, the JSON around them — when the drafts are fitted ({@link stageMessageWithDrafts}).
 */
export const DRAFTS_TASK_MARGIN = 2_000;

/**
 * {@link stageMessage} with the earlier stages' drafts fitted to what is left of the task
 * (ST4b, ST3c review 2 RV2-L1): the brief — the fitted briefing in its stage brief — is
 * measured as the task carries it, as JSON, and the drafts take what remains under
 * {@link TASK_TEXT_MAX_CHARS} ({@link fitDrafts}). Before, they were added whole beside a
 * briefing already fitted to 36,000 characters, and two challengers' drafts took the task
 * past what Claude Code reads in one piece.
 */
export const stageMessageWithDrafts = (
  templates: {
    readonly opening: PromptTemplate;
    readonly brief: PromptTemplate;
  },
  input: Omit<StageMessageInput, "drafts">,
  stages: readonly StageDrafts[],
): RoundMessage => {
  const bare = stageMessage(templates, { ...input, drafts: "" });
  const room =
    TASK_TEXT_MAX_CHARS -
    JSON.stringify(bare.brief ?? "").length -
    DRAFTS_TASK_MARGIN;
  return stageMessage(templates, {
    ...input,
    drafts: fitDrafts(stages, room),
  });
};

/** The built-in definition whose opening a stage of each role renders. */ /** The built-in definition whose opening a stage of each role renders. */
const STAGE_DEFINITION = {
  main: MAIN_AGENT_DEFINITION_ID,
  fallback: MAIN_AGENT_DEFINITION_ID,
  challenger: CHALLENGER_DEFINITION_ID,
  butler: BUTLER_DEFINITION_ID,
} as const;

/** The tag kind a stage's message and its task trigger carry, by role. */
export const STAGE_MESSAGE_KIND = {
  main: "planner-round",
  fallback: "planner-fallback",
  challenger: "planner-challenger",
  butler: "planner-butler",
} as const satisfies Record<Exclude<StageKind, "evaluator">, BitMessageKind>;

/** The stages that are sent a brief: all but an evaluator, whose message is a transcript. */
export type BriefedStage = Exclude<StageKind, "evaluator">;

/** What one stage of a round's chain is sent (goal-loop slice 4a). */
export interface StageMessageInput {
  readonly role: BriefedStage;
  /**
   * The chain's first stage gets the planner round brief; every later one the challenger
   * stage brief. The butler, which runs before the chain, is always `first`: the brief
   * wraps its inbox, and no drafts exist yet.
   */
  readonly first: boolean;
  readonly round: RoundPromptInput;
  /** A challenger's one-line brief and its stage number. */
  readonly challenger?:
    Pick<ChallengerPromptInput, "stage" | "challengerBrief"> | undefined;
  /** What the fallback main agent is told of the main agent's run (round fallback1). */
  readonly mainRun?: MainAgentRun | undefined;
  /** Every earlier stage's drafts, rendered (`renderDrafts`); unused by the first stage. */
  readonly drafts: string;
}

/**
 * One stage's message: its definition's opening, then the planner round brief (first stage)
 * or the challenger stage brief (every later one), in one tag — `planner-round` for the main
 * agent, `planner-challenger` for a challenger, `planner-butler` for the butler, whose
 * `round.briefing` is its inbox. `templates` is the target's text for each (an edit, a
 * custom's own text, or bit's).
 */
export const stageMessage = (
  templates: {
    readonly opening: PromptTemplate;
    readonly brief: PromptTemplate;
  },
  input: StageMessageInput,
): RoundMessage => {
  const openingSpec = momentSpec(STAGE_DEFINITION[input.role], "opening");
  const rendered = render(
    templates.opening,
    openingSpec,
    input.role === "main" || input.role === "fallback"
      ? mainOpeningValues(input.round)
      : input.role === "butler"
        ? butlerOpeningValues({
            goalId: input.round.goalId,
            scopeBlock: input.round.scopeBlock,
            facts: input.round.facts,
          })
        : challengerOpeningValues({
            goalId: input.round.goalId,
            budget: input.round.budget,
            stage: input.challenger?.stage ?? 1,
            challengerBrief: input.challenger?.challengerBrief ?? "",
            scopeBlock: input.round.scopeBlock,
            facts: input.round.facts,
          }),
  );
  // The fallback's is the main agent's, after what makes it the fallback (`fallback.ts`).
  const opening =
    input.role === "fallback" ? `${FALLBACK_OPENING}${rendered}` : rendered;
  const stageBrief = input.first
    ? render(
        templates.brief,
        briefSpec("planner-round"),
        roundBriefValues(input.round),
      )
    : render(
        templates.brief,
        briefSpec("challenger-stage"),
        challengerStageBriefValues({
          briefing: input.round.briefing,
          drafts: input.drafts,
        }),
      );
  const brief =
    input.mainRun === undefined
      ? stageBrief
      : `${mainAgentRunSection(input.mainRun)}\n${stageBrief}`;
  const prompt = wrapBitMessage({
    kind: STAGE_MESSAGE_KIND[input.role],
    framing: [opening, input.round.roundOpening ?? "", brief]
      .filter((piece) => piece !== "")
      .join("\n"),
  });
  return {
    prompt,
    briefingChars: input.round.briefing.length,
    promptChars: prompt.length,
    opening,
    // The round's opening goes with the brief into the stage's task (goal port B1): since
    // slice F the brief is what `bit_read_task` answers, and every round says why it began.
    brief:
      input.round.roundOpening === undefined || input.round.roundOpening === ""
        ? brief
        : `${input.round.roundOpening}\n${brief}`,
  };
};

/**
 * A round's opening section (goal-loop slice 6c; built-in code since goal port slice F, B1):
 * for a round the loop started, its opening — chosen by `kind` — rendered over the round's
 * values, then the "what changed" block unless the opening already carries it; for a round
 * the operator or the goal agent started (`kind` undefined), the "what changed" block alone.
 * Every round says why it started and what changed.
 *
 * A round whose butler did not finish says so first, in one line (surface tree ST3b-1, fix
 * round 1): {@link BUTLER_UNFINISHED_LINE}.
 */
export const roundOpeningSection = (
  kind: RoundOpeningKind | undefined,
  input: RoundOpeningInput,
): string =>
  input.butlerUnfinished === true
    ? `${BUTLER_UNFINISHED_LINE}\n\n${whyAndWhatChanged(kind, input)}`
    : whyAndWhatChanged(kind, input);

const whyAndWhatChanged = (
  kind: RoundOpeningKind | undefined,
  input: RoundOpeningInput,
): string => {
  const changed = renderWhatChanged(input.whatChanged, input.reader);
  if (kind === undefined) {
    // Plan next or the goal agent (goal port D1, 6c §6): one line says why, then what
    // changed; a challenger, which no opening is chosen for, says so too when it is known.
    const why =
      input.startedBy === undefined
        ? undefined
        : ROUND_START_REASONS[input.startedBy];
    return why === undefined
      ? `${changed}\n`
      : `WHY THIS ROUND STARTED: ${why}.\n\n${changed}\n`;
  }
  const rendered = render(
    ROUND_OPENINGS[kind],
    ROUND_OPENING_SPEC,
    roundOpeningValues(input),
  ).replace(/\s+$/, "");
  return rendered.includes(neutraliseTag(changed))
    ? `${rendered}\n`
    : `${rendered}\n\n${changed}\n`;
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

/**
 * The worker definition's opening, rendered (goal-loop slice 5b): what goes first in a
 * worker's first message, before its brief. `undefined` renders nothing — the brief alone.
 */
const workerOpening = (opening: PromptTemplate | undefined): string =>
  opening === undefined
    ? ""
    : // Its own paragraph: a blank line before the brief (slice 5b fix 1, L8).
      `${render(opening, momentSpec(WORKER_DEFINITION_ID, "opening"), NO_VALUES).replace(/\s+$/, "")}\n`;

/**
 * A worker's first message when it claims an intent: its definition's opening (the target's
 * text for the built-in worker, or a custom worker's own), then the Worker attempt brief, in
 * one `worker-attempt` tag. Without an opening, the brief alone.
 */
/**
 * The Worker attempt brief alone, untagged: what `bit_read_task` hands a worker as its
 * briefing (goal port slice F). Its persona is in its system prompt, not here.
 */
export const workerBriefText = (
  template: PromptTemplate,
  input: WorkerBriefInput,
): string =>
  render(template, briefSpec("worker-attempt"), workerBriefValues(input));

/** The Next-worker handoff alone, untagged: a continuing worker's briefing (slice F). */
export const handoffBriefText = (
  template: PromptTemplate,
  input: HandoffBriefInput,
): string =>
  render(template, briefSpec("next-worker-handoff"), handoffBriefValues(input));

export const workerAttemptMessage = (
  template: PromptTemplate,
  input: WorkerBriefInput,
  opening?: PromptTemplate,
): string =>
  wrapBitMessage({
    kind: "worker-attempt",
    framing: [
      workerOpening(opening),
      render(template, briefSpec("worker-attempt"), workerBriefValues(input)),
    ]
      .filter((piece) => piece !== "")
      .join("\n"),
  });

/**
 * The "Planner notes" section of a briefing (goal-loop slice 4b): the target's text for the
 * brief, rendered over the notes still waiting. Empty when none waits — the section is then
 * left out of the briefing altogether.
 */
export const plannerNotesSection = (
  template: PromptTemplate,
  notes: readonly PlannerNoteLine[],
  options: {
    /**
     * The round's butler did not finish (surface tree ST3b-2, O1): the notes are listed
     * with the sentence that says they wait, in place of the brief that asks for each to
     * be resolved.
     */
    readonly waitForButler?: boolean | undefined;
  } = {},
): string =>
  notes.length === 0
    ? ""
    : options.waitForButler === true
      ? plannerNotesWaiting(notes)
      : render(template, briefSpec("planner-notes"), plannerNotesValues(notes));

/**
 * What Overview's Answer sends the goal agent (goal-loop slice 4b): the "Answer the planner's
 * question" brief, in its own tag. The whole message is bit's.
 */
export const answerQuestionMessage = (
  template: PromptTemplate,
  input: AnswerQuestionInput,
): string =>
  wrapBitMessage({
    kind: "answer-question",
    framing: render(
      template,
      briefSpec("answer-question"),
      answerQuestionValues(input),
    ),
  });

/**
 * The next worker's first message (goal-loop slice 5a): its definition's opening (slice 5b),
 * then the "Next-worker handoff" brief, in one `worker-handoff` tag.
 */
export const handoffMessage = (
  template: PromptTemplate,
  input: HandoffBriefInput,
  opening?: PromptTemplate,
): string =>
  wrapBitMessage({
    kind: "worker-handoff",
    framing: [
      workerOpening(opening),
      render(
        template,
        briefSpec("next-worker-handoff"),
        handoffBriefValues(input),
      ),
    ]
      .filter((piece) => piece !== "")
      .join("\n"),
  });

/** What the finishing worker is asked for its handoff summary (goal-loop slice 5a). */
export const summaryRequestMessage = (
  template: PromptTemplate,
  input: SummaryRequestInput,
): string =>
  wrapBitMessage({
    kind: "handoff-summary-request",
    framing: render(
      template,
      briefSpec("handoff-summary-request"),
      summaryRequestValues(input),
    ),
  });

/**
 * The wind-down request (slice 6d): into a running worker's or planner stage's session when
 * its goal is paused, ended or completed, in its own bit-only tag.
 */
export const windDownRequestMessage = (
  template: PromptTemplate,
  input: WindDownRequestInput,
): string =>
  wrapBitMessage({
    kind: "wind-down-request",
    framing: render(
      template,
      briefSpec("pause-wind-down-request"),
      windDownRequestValues(input),
    ),
  });

/** The "Resume after pause" brief alone, untagged: a resumed attempt's briefing (slice 6d). */
export const resumeAfterPauseBriefText = (
  template: PromptTemplate,
  input: ResumeAfterPauseInput,
): string =>
  render(
    template,
    briefSpec("resume-after-pause"),
    resumeAfterPauseValues(input),
  );

/**
 * The main agent's stop message into the attempt it stops (goal-loop slice 6c), in its own
 * bit-only tag: the reason and the message are the agent's words, neutralised.
 */
export const attemptStopMessage = (reason: string, message: string): string =>
  wrapBitMessage({
    kind: "attempt-stop",
    framing: attemptStopText(neutraliseTag(reason), neutraliseTag(message)),
  });

/** What {@link afterCompactionMessage} is built from. */
export interface AfterCompactionInput {
  /** The session as bit reads it now: what the registry's contributors speak of. */
  readonly session: SessionState;
  /** The attempt's compaction this is, for a worker's session; absent for any other. */
  readonly count?: number | undefined;
  /**
   * The goal's *Re-send state after a compaction*, as the attempt was started under it.
   * Off: the registry's lines are not sent.
   */
  readonly resendState: boolean;
  /** The attempt reached its goal's *Hand off after … compactions* with this one. */
  readonly handOff?: boolean | undefined;
  /** That number, when this compaction is past it: the request is being asked again. */
  readonly handOffAfter?: number | undefined;
}

/**
 * The one message bit sends a session after a compaction (findings loop PC), in an
 * `after-compaction` tag: bit's first line, then the target's "After a compaction" text
 * round what the registry says of the session, then — for an attempt that reached its
 * goal's number of compactions — the request to hand off.
 *
 * **Empty when there is nothing to send**: re-sending is off or no contributor has a line,
 * and no hand-off is due. The caller sends nothing then.
 */
export const afterCompactionMessage = (
  template: PromptTemplate,
  input: AfterCompactionInput,
): string => {
  const state = input.resendState
    ? sessionStateText(input.session, "after-compaction")
    : "";
  const parts = [
    state === ""
      ? undefined
      : render(template, briefSpec("after-compaction"), {
          variables: { session_state: state },
          blocks: {},
        }),
    input.handOff === true && input.count !== undefined
      ? handOffRequest({
          count: input.count,
          handOffAfter: input.handOffAfter,
          kind: input.session.kind?.kind,
          pendingReportId:
            input.session.pendingReport?.decided === false
              ? input.session.pendingReport.reportId
              : undefined,
        })
      : undefined,
  ].filter((part): part is string => part !== undefined);
  return parts.length === 0
    ? ""
    : wrapBitMessage({
        kind: "after-compaction",
        framing: [afterCompactionHeader(input.count), ...parts].join("\n\n"),
      });
};

/**
 * The reminder a worker gets once when its turn ends without `end_attempt` (bug-forge C3),
 * in its own bit-only tag.
 */
/**
 * The first message into a reopened session (bug-forge C4): bit's first line naming the
 * attempt the session now works as, then the target's "Resume in the same session" text
 * (bug-forge E), in a `worker-session-resume` tag. The first line is never the file's.
 */
export const resumedSessionMessage = (
  template: PromptTemplate,
  input: ResumedSessionInput,
): string =>
  wrapBitMessage({
    kind: "worker-session-resume",
    framing: `${resumedSessionHeader(input.attemptId, input.previousAttemptId)}${
      // The verdict it was woken for (findings loop F6c), else the report it still waits on.
      input.verdicts !== undefined && input.verdicts !== ""
        ? `\n\n${input.verdicts}`
        : input.pendingReport === undefined
          ? ""
          : `\n\n${pendingReportLine(input.pendingReport)}`
    }\n\n${render(
      template,
      briefSpec("resumed-session"),
      resumedSessionValues(input),
    )}`,
  });

/**
 * The reminder a worker gets once when its turn ends without `end_attempt` (bug-forge C3),
 * in its own bit-only tag: the target's text for the `end-attempt-reminder` brief (E).
 */
export const endAttemptReminderMessage = (template: PromptTemplate): string =>
  wrapBitMessage({
    kind: "end-attempt-reminder",
    framing: render(template, briefSpec("end-attempt-reminder"), NO_VALUES),
  });

/**
 * The operator's message to a running worker (bug-forge C3, A12 W2): bit's framing in an
 * `operator-message` tag, then the operator's words, unaltered, after it — so a replay draws
 * them as the operator's.
 */
export const operatorWorkerMessage = (message: string): string =>
  wrapBitMessage({
    kind: "operator-message",
    framing: `${OPERATOR_WORKER_MESSAGE_TEXT}\n\n${OPERATOR_MESSAGE_FOLLOWS}`,
    operatorMessage: message,
  });

/** A steer from the main agent into a running attempt, in its own tag (decision 4). */
export const attemptSteerMessage = (message: string): string =>
  wrapBitMessage({
    kind: "attempt-steer",
    framing: attemptSteerText(neutraliseTag(message)),
  });

/**
 * A goal-agent session's message into a running attempt (goal-loop slice 6a), in its own
 * bit-only tag: the goal agent's words neutralised, never as the operator's.
 */
export const goalAgentWorkerMessage = (
  message: string,
  critical: boolean,
): string =>
  wrapBitMessage({
    kind: "goal-agent-message",
    framing: goalAgentMessageText(neutraliseTag(message), critical),
  });

/** The most a goal agent's one-line reason may hold at the tool boundary (fix 2, F4). */
export const AGENT_REASON_MAX_CHARS = 300;

/**
 * A goal agent's one-line text — a critical action's `why`, a stop's reason — as one line
 * (slice 6a, fix 2): every run of whitespace becomes one space, including the line breaks
 * JavaScript's `\s` misses — NEL (U+0085) — besides U+2028 and U+2029 (fix 3).
 */
export const oneLine = (text: string): string =>
  text.replace(/[\s\u0085\u2028\u2029]+/gu, " ").trim();

/** What introduces the operator's own words in a critical-action answer. */
export const CRITICAL_OPERATOR_WORDS_PREFIX = "Their own words: ";

/** What a critical action was about, in bit's own facts: never the agent's text. */
export interface CriticalActionAbout {
  readonly kind: "message" | "stop";
  readonly attemptId: string;
  /** bit's name for the worker: "Worker 2", or "the worker of attempt 3". */
  readonly worker: string;
}

const aboutWords = (about: CriticalActionAbout): string =>
  `your ${about.kind === "stop" ? "request to stop" : "critical message to"} ${neutraliseTag(about.worker)} (attempt ${neutraliseTag(about.attemptId)})`;

/**
 * bit telling a goal-agent session what came of one of its critical actions (slice 6a).
 * The answer to `message_worker`/`request_worker_stop` arrives this way rather than as the
 * tool's result, because the operator may take longer to answer than a tool call may wait.
 *
 * Plain and short (fix 4): which action, what the operator chose and what happened — and
 * their own words on a line of their own when they wrote some. The agent's own reason is
 * not repeated: it wrote it, and it is in its own transcript. Every value is neutralised
 * (fix 1, M2), so none can close bit's tag.
 */
export const criticalActionAnswerMessage = (
  input:
    | {
        readonly outcome: "answered";
        readonly actionId: string;
        readonly about: CriticalActionAbout;
        /** bit's own sentence about the operator's answer. */
        readonly said: string;
        readonly operatorWords?: string | undefined;
      }
    | {
        readonly outcome: "withdrawn";
        readonly actionId: string;
        readonly about: CriticalActionAbout;
        /** Why it was withdrawn, as a clause: "the goal ended before the operator answered". */
        readonly because: string;
      },
): string =>
  wrapBitMessage({
    kind: "critical-action-answer",
    framing: (input.outcome === "withdrawn"
      ? [
          `Your critical action ${neutraliseTag(input.actionId)} — ${aboutWords(input.about)} — was withdrawn: ${neutraliseTag(input.because)}. Nothing was sent or stopped.`,
        ]
      : [
          `The operator answered your critical action ${neutraliseTag(input.actionId)}: ${aboutWords(input.about)}.`,
          neutraliseTag(input.said),
          ...(input.operatorWords === undefined ||
          input.operatorWords.trim() === ""
            ? []
            : [
                `${CRITICAL_OPERATOR_WORDS_PREFIX}${neutraliseTag(input.operatorWords.trim())}`,
              ]),
        ]
    ).join("\n"),
  });
