/**
 * A goal: an objective within one target's investigation, and the lifecycle it has.
 *
 * A target is the system under test and the hunt is the investigation of it over time —
 * not a row, it _is_ the target. A goal is a durable record inside that investigation:
 * something the operator (and a planner) is trying to establish. Intents hang off a goal and
 * attempts off an intent; `goals.target_id`, `intents.goal_id` and `attempts.intent_id`
 * already say so, and nothing here re-parents them.
 *
 * ## A goal has a title, and the title is the goal
 *
 * Two or three sentences saying what to establish (A8). There is no separate description:
 * two fields meaning one thing is a schema that disagrees with itself the first time they
 * differ. Migration `0004` folded the old `name` and `description` columns into `title`,
 * keeping the description's words, since they were the objective.
 *
 * ## Statuses
 *
 * {@link GoalStatus}: a goal is **running** or **paused** while it is open, and ends in one
 * of three ways. Who recorded an ending and why are kept beside it ({@link GoalEndedBy},
 * `endReason`).
 *
 * Browser-safe: Effect Schema only. No server, Bun, Node or persistence imports.
 */
import { Schema } from "effect";

import { GoalSettingsSource } from "./goalSettings";

/** Epoch milliseconds. `Schema.Finite` so NaN and Infinity are refused, not shipped. */
const EpochMillis = Schema.Finite.annotate({
  description: "Epoch milliseconds.",
});

/**
 * Where a goal is in its life (A8).
 *
 * - `running` — open, and the agent loop may start planner rounds and attempts under it.
 * - `paused` — open, and **nothing new starts**: no planner round, no attempt. Work already
 *   running is not interrupted by this slice; Resume puts the goal back to `running`.
 *   **Every goal starts here** (bug-forge 5, 2026-11-28), never having run: the operator
 *   starts it, and that first Resume reads Start (`GoalView.startedAt` is null until then).
 * - `completed_met` — the objective was established, by the planner (`objective_met`) or by
 *   the operator's Mark as complete. Terminal.
 * - `completed_not_met` — the planner found nothing new for the configured number of rounds
 *   in a row (`endAsNotMetAfter`), or it ruled the objective out on the goal's negative
 *   observations (`ruled_out`, round goaldef: "Not met · ruled out"). Terminal.
 * - `ended` — the operator ended the goal ("Ended by operator"). Terminal.
 *
 * There is no way back from a terminal status. A goal that turns out to need more work is a
 * new goal, so the record of what was concluded, by whom and when, is never overwritten.
 */
export const GoalStatus = Schema.Literals([
  "running",
  "paused",
  "completed_met",
  "completed_not_met",
  "ended",
]);
export type GoalStatus = typeof GoalStatus.Type;

/** The three statuses a goal can be ended into. */
export const GoalEndStatus = Schema.Literals([
  "completed_met",
  "completed_not_met",
  "ended",
]);
export type GoalEndStatus = typeof GoalEndStatus.Type;

/** Whether a goal is still open: running or paused. A terminal goal refuses every change. */
export const goalIsOpen = (status: GoalStatus): boolean =>
  status === "running" || status === "paused";

/**
 * The most characters one ending criterion holds (round goaldef). Both are read whole by
 * every planner round, so they are bounded like a planner note is.
 */
export const GOAL_CRITERION_MAX_CHARS = 2000;

/** An ending criterion as stored: trimmed, and at most {@link GOAL_CRITERION_MAX_CHARS}. */
const GoalCriterion = Schema.Trim.check(
  Schema.isMaxLength(GOAL_CRITERION_MAX_CHARS),
);

/**
 * What a goal's planner close rests on (round goaldef; UAT items 5 and 7): every planner
 * ending states its basis, and it is kept beside the ending.
 *
 * - `finding` — Met on accepted findings of the goal, named in `findingIds`. The only way a
 *   goal that ends on a finding closes Met by its planner.
 * - `no_finding` — Met with no finding, on a knowledge goal: `noFindingReason` says why none.
 * - `ruled_out` — Not met, ruled out: `observationIds` are the goal's own negative
 *   observations the close cites.
 *
 * `criterion` is the goal's criterion the close satisfies, as it stood when the goal
 * closed — the positive one for a Met close, the negative one for ruled out — and absent
 * when the goal had none: the planner's own judgement then, as before.
 */
export const GoalEndBasis = Schema.Struct({
  kind: Schema.Literals(["finding", "no_finding", "ruled_out"]),
  findingIds: Schema.Array(Schema.String),
  observationIds: Schema.Array(Schema.String),
  noFindingReason: Schema.optionalKey(Schema.String),
  criterion: Schema.optionalKey(Schema.String),
});
export type GoalEndBasis = typeof GoalEndBasis.Type;

/** How a goal its planner ruled out reads, everywhere its status is shown (round goaldef). */
export const GOAL_RULED_OUT_WORDS = "Not met · ruled out";

/**
 * Who ended a goal.
 *
 * - `operator` — a person, through the browser.
 * - `planner` — a planner round recorded `objective_met` on its disposition, which ends
 *   the goal in the same transaction (`record_round_disposition`).
 * - `goal_agent` — the goal conversation's own agent called `end_goal`. **No longer
 *   written:** the operator decided on 2026-11-07 that the goal agent can never end or
 *   complete a goal, and the tool is gone. The literal stays because rows written before
 *   then hold it, and rewriting who ended a goal would falsify the record.
 */
export const GoalEndedBy = Schema.Literals([
  "planner",
  "operator",
  "goal_agent",
]);
export type GoalEndedBy = typeof GoalEndedBy.Type;

/**
 * What creating one goal needs. Host-facing: the store takes this, a browser does not
 * send it ({@link GoalDraft} is what a browser sends).
 *
 * `goalId` is host-owned, like the one `AddIntentInput` takes: the store checks it and
 * never mints it, because the host is what knows whether this is a new goal or a retry of
 * one it already has an id for.
 */
export const OpenGoalInput = Schema.Struct({
  /** Stable operation identity. An exact retry replays; conflicting reuse is refused. */
  operationId: Schema.NonEmptyString,
  goalId: Schema.NonEmptyString,
  /** The goal, in the operator's words. Never empty: a goal with no objective is noise. */
  title: Schema.NonEmptyString,
  /**
   * Where the goal's settings are copied from. Absent means `"defaults"`: the target's goal
   * defaults, or the built-in ones while the target has saved none. Resolved inside the
   * transaction that writes the goal, so a defaults save racing a create is either wholly
   * before it or wholly after.
   */
  settingsFrom: Schema.optional(GoalSettingsSource),
  /**
   * Whether the goal ends on a finding (round goaldef). Absent means it does, which is also
   * what every goal created before this field reads as. False makes a knowledge goal.
   */
  endsOnFinding: Schema.optional(Schema.Boolean),
  /** When the goal should be ended as a confident positive. Absent or empty: none. */
  positiveCriterion: Schema.optional(Schema.String),
  /** When the goal should be ended as a confident negative. Absent or empty: none. */
  negativeCriterion: Schema.optional(Schema.String),
});
export type OpenGoalInput = typeof OpenGoalInput.Type;

/** What opening a goal returns. */
export const OpenGoalResult = Schema.Struct({
  goalId: Schema.String,
  /** True when this call replayed an existing receipt rather than writing anew. */
  replayed: Schema.Boolean,
});
export type OpenGoalResult = typeof OpenGoalResult.Type;

/** What ending one goal needs. Host-facing, like {@link OpenGoalInput}. */
export const EndGoalInput = Schema.Struct({
  /** Stable operation identity. An exact retry replays; conflicting reuse is refused. */
  operationId: Schema.NonEmptyString,
  goalId: Schema.NonEmptyString,
  /** What the goal is ended into. An open status is not an ending and is not accepted. */
  status: GoalEndStatus,
  endedBy: GoalEndedBy,
  /** Why. Empty is legitimate and means none was given; it is stored as given. */
  reason: Schema.String,
  /** The planner round that finished it, when the planner did (goal-loop slice 4a). */
  roundId: Schema.optional(Schema.String),
  /** What a planner's close rests on (round goaldef). Absent for every other ending. */
  basis: Schema.optional(GoalEndBasis),
});
export type EndGoalInput = typeof EndGoalInput.Type;

/** What ending a goal returns. */
export const EndGoalResult = Schema.Struct({
  goalId: Schema.String,
  status: GoalEndStatus,
  endedBy: GoalEndedBy,
  /** When the ending was recorded. On a replay this is the original time, not now. */
  endedAt: EpochMillis,
  /** True when this call replayed an existing receipt rather than writing anew. */
  replayed: Schema.Boolean,
});
export type EndGoalResult = typeof EndGoalResult.Type;

/**
 * How much hangs under one goal, as a snapshot.
 *
 * Counts, not lists: a goal row in a list wants to say "this one has work under it" and a
 * list of every intent would make the list the size of the investigation. A running
 * attempt may add to them between being read and being rendered.
 */
export const GoalCounts = Schema.Struct({
  /** Intents under this goal. Zero is the ordinary state of a goal nothing has planned for. */
  intents: Schema.Int,
  /** Attempts under any of this goal's intents. */
  attempts: Schema.Int,
  /** Observations recorded under any of this goal's intents. */
  observations: Schema.Int,
});
export type GoalCounts = typeof GoalCounts.Type;

/**
 * One goal's intents by status, for the list's Intents column and the Overview's glance.
 * Every status the vocabulary has today, zeros included, so a box never moves. Later slices
 * add the new intent statuses (positive, inconclusive, negative, closed by planner, …).
 */
export const IntentStatusCounts = Schema.Struct({
  proposed: Schema.Int,
  open: Schema.Int,
  claimed: Schema.Int,
  /** Completed intents by outcome (goal-loop slice 5a). */
  completedPositive: Schema.Int,
  completedInconclusive: Schema.Int,
  completedNegative: Schema.Int,
  /** Drafts a planner round's main agent closed by citing attempts (goal-loop slice 4a). */
  closedByPlanner: Schema.Int,
  /** Intents the operator rejected (slice 5a; `abandoned` before it). */
  rejected: Schema.Int,
});
export type IntentStatusCounts = typeof IntentStatusCounts.Type;

/**
 * Whether a goal waits on the operator, and why. **Derived by the server in one function**
 * (`goalAttention` in the store), and read by the Goals list, the goal header, the Chat
 * tab's dot and Agent sessions' Needs you. Never derived again in a browser.
 */
export const GoalAttention = Schema.Struct({
  /** Whether "Needs your attention" shows. False for a goal that is not running. */
  needed: Schema.Boolean,
  /**
   * The reasons it is on, for the goal's page to name: `approvals` — more than half of the
   * goal's open intents await approval; `planner_questions` — a planner question waits on
   * the operator (goal-loop slice 4b); `critical_actions` — a goal-agent session asks the
   * operator to approve a critical action (slice 6a: a critical message to a worker, or a
   * worker stop), until it is answered.
   */
  reasons: Schema.Array(
    Schema.Literals([
      "approvals",
      "planner_questions",
      "critical_actions",
      // A positive the triager could not check (findings loop F4): only the operator's
      // Re-triage, Mark valid or Dismiss moves it, and its intent stays open until then.
      "triage_pending",
      // A report whose review failed (findings loop F6b-1): only the operator's Re-run,
      // Accept or Return moves it.
      "reports_waiting",
      // A side-quest still proposed (findings loop F8b fix 1): only the operator's Approve
      // or Decline moves it, on a running or a paused goal — and Decline alone on an ended
      // one, which raises it too (fix 2, RV2-M1).
      "side_quests",
    ]),
  ),
});
export type GoalAttention = typeof GoalAttention.Type;

/** Why a goal's agents wind down (slice 6d): what happened to the goal. */
export const WindDownWhy = Schema.Literals(["paused", "ended", "completed"]);
export type WindDownWhy = typeof WindDownWhy.Type;

/** A goal's wind-down as the goal page shows it: "Pausing · 2 agents winding down · 4:12 left". */
export const GoalWindDownView = Schema.Struct({
  why: WindDownWhy,
  /** When it started: its clock. End during a pause's wind-down keeps it. */
  startedAt: EpochMillis,
  /** Workers and planner stages of the goal still winding down. */
  agents: Schema.Int,
  /** When the last of them is force-stopped, at the latest. */
  deadlineAt: EpochMillis,
});
export type GoalWindDownView = typeof GoalWindDownView.Type;

/** What a browser reads about one goal. */
export const GoalView = Schema.Struct({
  goalId: Schema.String,
  /** The target this goal belongs to. A goal never moves between targets. */
  targetId: Schema.String,
  /** The goal itself: two or three sentences saying what to establish. */
  title: Schema.String,
  /**
   * Whether the goal ends on a finding (round goaldef). True for every goal created before
   * the field existed. False is a knowledge goal: its planner may close it Met with no
   * finding.
   */
  endsOnFinding: Schema.Boolean,
  /** When to end it as a confident positive, in the operator's words. Absent: none set. */
  positiveCriterion: Schema.optionalKey(Schema.String),
  /** When to end it as a confident negative, in the operator's words. Absent: none set. */
  negativeCriterion: Schema.optionalKey(Schema.String),
  status: GoalStatus,
  createdAt: EpochMillis,
  /**
   * When the operator first started the goal. Null for a goal that has never run — every
   * goal is created paused — whose Resume reads **Start** (bug-forge 5).
   */
  startedAt: Schema.NullOr(EpochMillis),
  /** When the goal was ended. Null while it is open, and only then. */
  endedAt: Schema.NullOr(EpochMillis),
  /** Who ended it. Null while it is open, and only then. */
  endedBy: Schema.NullOr(GoalEndedBy),
  /**
   * Why it was ended, as given. Null while open. An ended goal with an empty string here
   * was ended with no reason; null means it has not been ended at all.
   */
  endReason: Schema.NullOr(Schema.String),
  /**
   * The planner round that finished the goal, when the planner did (goal-loop slice 4a):
   * its number in the goal's rounds and, for Not met, how many rounds in a row found
   * nothing new. `null` for a goal the operator ended or that is still open.
   */
  endedInRound: Schema.NullOr(
    Schema.Struct({
      roundId: Schema.String,
      number: Schema.Int,
      nothingNewRounds: Schema.NullOr(Schema.Int),
    }),
  ),
  /**
   * What the planner's close rests on (round goaldef): the findings a Met names, "no
   * finding" with its reason, or the negative observations a ruled-out close cites. Absent
   * for an open goal, an operator's ending, and a planner ending from before the field.
   */
  endBasis: Schema.optionalKey(GoalEndBasis),
  counts: GoalCounts,
  intentStatus: IntentStatusCounts,
  /** Pinned goals sit in their own band at the top of the list. Per goal, persisted. */
  pinned: Schema.Boolean,
  /** See {@link GoalAttention}. */
  attention: GoalAttention,
  /**
   * Planner questions waiting on the operator (goal-loop slice 4b): what the Goals list and
   * the goal header count. Each one puts `planner_questions` in {@link attention}'s reasons
   * while the goal runs; none of them holds anything back.
   */
  openPlannerQuestions: Schema.Int,
  /**
   * Critical actions waiting on the operator in this goal's goal-agent sessions (slice 6a).
   * Each puts `critical_actions` in {@link attention}'s reasons while the goal runs.
   */
  pendingCriticalActions: Schema.Int,
  /**
   * Positives of this goal whose triage is pending (findings loop F4): the triager could not
   * check them, and nothing moves one but the operator. Each puts `triage_pending` in
   * {@link attention}'s reasons, on a running or a paused goal. Absent on an answer from a
   * build before triage: none.
   */
  triagePending: Schema.optionalKey(Schema.Int),
  /**
   * Reports of this goal whose review failed (findings loop F6b-1): each waits for the
   * operator's Re-run, Accept or Return, and puts `reports_waiting` in {@link attention}'s
   * reasons on a running or a paused goal. Absent: none.
   */
  reportsWaiting: Schema.optionalKey(Schema.Int),
  /**
   * Side-quests of this goal still proposed (findings loop F8b fix 1): only the operator's
   * Approve or Decline moves one. Any of them puts `side_quests` in {@link attention}'s
   * reasons, whatever the goal's status (fix 2: an ended goal's can only be declined).
   * Absent: none.
   */
  sideQuestsWaiting: Schema.optionalKey(Schema.Int),
  /**
   * Of {@link intentStatus}'s `rejected`, the proposals the operator declined (findings loop
   * F8b fix 2): rejected while still proposed, a side-quest or not. The Goals list counts
   * them as "declined", the word the Intents tab gives each. Absent: none.
   */
  proposalsDeclined: Schema.optionalKey(Schema.Int),
  /**
   * Open intents whose newest attempt ended with its outcome unknown (`uncertain`): a
   * server stop or a restart's recovery could not learn how it ended, and nothing has run
   * since. What the Goals list row and the Overview say until the operator resumes or
   * reopens it (bug-forge C1 fix 1, M1).
   */
  unknownOutcomes: Schema.Int,
  /** The latest moment anything under the goal moved: its own row, an intent, an attempt or a round. */
  updatedAt: EpochMillis,
  /**
   * The goal's wind-down while it runs (slice 6d, bug-forge B), or null: Pause, End goal,
   * Mark as complete or the planner's Met / Not met asked its running workers and planner
   * stage to wrap up. `agents` is how many still run under it, `deadlineAt` when the last of
   * them is force-stopped at the latest. Goal-agent chats are never part of it.
   */
  windDown: Schema.NullOr(GoalWindDownView),
});
export type GoalView = typeof GoalView.Type;

/**
 * What the create form submits.
 *
 * **The server mints the goal id and the operation id; a browser never names either.** An
 * id a browser chose is an id a browser could reuse against another target's goal, and an
 * operation id a browser chose would make a double-click and a deliberate second goal
 * indistinguishable.
 *
 * The title is trimmed on the way in, so one of only whitespace is empty and refused before
 * anything is written.
 */
export const GoalDraft = Schema.Struct({
  /** The goal. Required, and not blank. */
  title: Schema.Trim.check(Schema.isNonEmpty()),
  /**
   * Where the new goal's settings are copied from: the target's defaults (absent, and the
   * split button's main action) or the built-in ones (its menu's "Start from built-in
   * defaults").
   */
  settingsFrom: Schema.optional(GoalSettingsSource),
  /** "Ends on a finding" (round goaldef): ticked when absent. Unticked is a knowledge goal. */
  endsOnFinding: Schema.optional(Schema.Boolean),
  /** "When should this goal be ended as a confident positive". Optional; blank is none. */
  positiveCriterion: Schema.optional(GoalCriterion),
  /** "When should this goal be ended as a confident negative". Optional; blank is none. */
  negativeCriterion: Schema.optional(GoalCriterion),
});
export type GoalDraft = typeof GoalDraft.Type;

/**
 * An edit of a goal's definition (round goaldef, UAT item 7): what the goal agent's
 * `edit_goal` saves once the operator confirmed it. Every field is optional and an absent
 * one is left as it is; a criterion given as blank is cleared. There is no versioning and
 * no record of who edited (the operator's decision): the goal simply reads as edited, and
 * the next planner round is briefed from it.
 */
export const GoalEdit = Schema.Struct({
  title: Schema.optional(Schema.Trim.check(Schema.isNonEmpty())),
  endsOnFinding: Schema.optional(Schema.Boolean),
  positiveCriterion: Schema.optional(GoalCriterion),
  negativeCriterion: Schema.optional(GoalCriterion),
});
export type GoalEdit = typeof GoalEdit.Type;

/** A goal's definition: what the creation form sets and `edit_goal` changes. */
export interface GoalDefinition {
  readonly title: string;
  readonly endsOnFinding: boolean;
  /** Null: none set. */
  readonly positiveCriterion: string | null;
  readonly negativeCriterion: string | null;
}

/**
 * A goal's ending rules as lines of text, for every agent that is told the goal (round
 * goaldef): whether it ends on a finding, then each criterion that is set. An empty
 * criterion is left out, which is the operator's rule for every place the goal is shown.
 */
export const goalDefinitionLines = (
  goal: Omit<GoalDefinition, "title">,
): readonly string[] => [
  goal.endsOnFinding
    ? "Ends on a finding: yes. It closes met only on an accepted finding."
    : "Ends on a finding: no. This is a knowledge goal: it can close met with no finding.",
  ...(goal.positiveCriterion === null || goal.positiveCriterion === ""
    ? []
    : [`End it as a confident positive when: ${goal.positiveCriterion}`]),
  ...(goal.negativeCriterion === null || goal.negativeCriterion === ""
    ? []
    : [`End it as a confident negative when: ${goal.negativeCriterion}`]),
];

/** The two endings an operator records from the goal page: Mark as complete, End goal. */
export const GoalOperatorEndStatus = Schema.Literals([
  "completed_met",
  "ended",
]);
export type GoalOperatorEndStatus = typeof GoalOperatorEndStatus.Type;

/**
 * What the end control submits. The goal is in the path and the ender is not here at all:
 * this route is the operator's, so `endedBy` is `"operator"` by construction, never by the
 * payload's say-so. `completed_not_met` is the planner's finding and is not offered here.
 */
export const GoalEndDraft = Schema.Struct({
  status: GoalOperatorEndStatus,
  /** Why, in the operator's words. Empty means none given. */
  reason: Schema.String,
});
export type GoalEndDraft = typeof GoalEndDraft.Type;

/** Pauses a running goal (`paused: true`) or resumes a paused one (`paused: false`). */
export const GoalPauseDraft = Schema.Struct({ paused: Schema.Boolean });
export type GoalPauseDraft = typeof GoalPauseDraft.Type;

/**
 * Whether a goal has never run: created paused and not yet started (bug-forge 5). Its
 * Resume reads **Start** everywhere Resume appears.
 */
export const goalNeverStarted = (goal: {
  readonly status: GoalStatus;
  readonly startedAt: number | null;
}): boolean => goal.status === "paused" && goal.startedAt === null;

/** The word on a paused goal's resume action: Start until it has run, then Resume. */
export const goalResumeWord = (goal: {
  readonly status: GoalStatus;
  readonly startedAt: number | null;
}): "Start" | "Resume" => (goalNeverStarted(goal) ? "Start" : "Resume");

/**
 * A goal's objective with how it ends, as one text (round goaldef): what a goal agent's
 * opening holds where it held the title alone.
 */
export const goalObjectiveText = (goal: GoalDefinition): string =>
  [goal.title, "", "How this goal ends:", ...goalDefinitionLines(goal)].join(
    "\n",
  );
