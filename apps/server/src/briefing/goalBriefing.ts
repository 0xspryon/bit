/**
 * The goal briefing: one planner round's whole input, arranged by what to plan from (goal
 * port G2, the operator's decisions of 2026-11-21).
 *
 * `briefing.ts` builds the **intent**-scoped briefing a worker session gets, and its
 * header is the reasoning this file inherits: everything is read from the store at a
 * recorded sequence and nothing from a previous transcript; the two record formats are
 * rendered differently rather than smoothed together, because manufacturing actors and
 * per-action counts out of summary prose would be fabrication. This briefing prints no
 * observation body; `read_observation` returns one through {@link observationRecord}, which
 * renders it with that file's own {@link observationBody}, so a worker's briefing and a
 * planner's read show one observation one way.
 *
 * **Every observation is named once; no body is printed** (thin briefing 2, the operator's
 * decisions of 2026-11-26). Until G2 this briefing printed every observation in full; G2
 * printed a selection, and the selection was still three quarters of the text. Now:
 *
 * 1. the goal, why this round started and what changed (the caller's `opening`);
 * 2. the work: open questions — dimensions, attached to the observation that raised them
 *    and never hung on endpoints (the operator: anchoring them to endpoints biases a planner
 *    towards single-endpoint bugs and away from multi-endpoint flows) — then the intents,
 *    what runs now and the operator's questions and notes;
 * 3. **Observations**: one line per observation, ascending — id, outcome, actors, the
 *    worker's result line (or its tested claim, labelled as the claim, when it has none),
 *    its flow, what supersedes it, and whether it is new since the previous round;
 * 4. **API structure** (surface tree ST2): the target's surface tree as this goal sees it,
 *    one line per node with counts and no observation — `read_node_observations(path)`
 *    returns what is recorded on one — then the "untested known endpoints" hint. The one
 *    section with a bound (ST2 review 1, L1; {@link structureListing}): the nodes this goal
 *    has something on and those above them, the rest counted, 150 lines of it — every
 *    host, and below them whole levels only: a level that does not fit is one line that
 *    counts it and names the `read_surface` call that lists it (surface tree ST3a).
 *
 * `read_observation(observation_id)` returns any observation's full record. No intent and
 * no observation is omitted. Above the configured ceiling the build lists intents on short
 * lines, then fits its lists as a task's are fitted, and **refuses** only past that
 * ({@link overCeilingForm}).
 *
 * **What G2 gave up: the stable prefix.** The old order put every observation first and
 * every moving part after {@link PREPARATION_HEADING}, so a briefing extended the previous
 * one byte for byte. The operator's order puts what moves — the opening, the questions, the
 * intents — first, for emphasis, and which bodies are printed changes from round to round,
 * so no prefix of this text is stable any more. A reader diffing two briefings now diffs
 * sections, and a provider's prefix cache reuses only the framing before the briefing.
 */
import {
  findingIndexLine,
  type FindingSummary,
  CONTESTED_MARK,
  constraintLines,
  constraintNodeLabel,
  intentInconclusiveReason,
  intentResultPhrase,
  intentStatusWords,
  isDeclinedProposal,
  isSideQuest,
  withInconclusiveReason,
  TRIAGE_CAUSE_LABELS,
  type IntentResultView,
  type AttemptEndForReason,
  type BriefedConstraints,
  type BriefedObservation,
  type GoalBriefing,
  type GoalBriefingIntent,
  type InconclusiveReason,
  type Observation,
  type OpenQuestion,
  type RunningAttemptBrief,
  type SurfaceStructureNode,
  goalDefinitionLines,
  questionsSummary,
  rejectedByWords,
} from "@bit/contracts";
import { literalDefault } from "@bit/env";
import { Effect, Option, Schema } from "effect";

import {
  PREPARATION_HEADING,
  observationBody,
  openQuestionsOf,
  outcomeOf,
  leftOutLine,
  renderOpenQuestions,
} from "./briefing";
import {
  attemptEndFacts,
  intentResultOf,
  type AttemptEndFacts,
} from "./intentResult";
import { ObservationStore, type StoredIntent } from "../persistence/store";
import { WorkerActivity } from "../run/workerActivity";
import {
  attemptPill,
  countedOutcome,
  pillText,
  refusalLine,
  refusedWorkerOf,
} from "../run/workerChain";
import {
  BRIEFING_CONSTRAINTS_HEADING,
  briefingTime,
  intentShortLine,
  intentsLeftOutLine,
  plannerNotesSection,
  rankIntents,
  renderPlannerNotes,
  SIDE_QUEST_RULE,
  SIDE_QUESTS_INTRO,
  neutraliseTag,
  pausesAndStopsLines,
  refusedWorkerWords,
  sideQuestLine,
  sideQuestsLeftOutLine,
  type WhatChanged,
} from "@bit/prompts";
import { briefText } from "../agent/promptTexts";
import { contextLines, readContexts } from "./contexts";
import { actorsText, briefedObservations, oneLineClaim } from "./coverage";
import {
  LINKED_GOAL_LINE,
  readableContext,
  readableIndex,
  readableObservations,
} from "./readable";

/**
 * The default ceiling on a rendered goal briefing, in characters.
 *
 * The figure is the default of `@bit/env`'s `GOAL_BRIEFING_MAX_CHARS` entry, which
 * `main.ts` reads over it. 320 000 characters is a starting point rather than a finding: it is roughly
 * the order of a long-context window once a character is taken as a fraction of a token,
 * and it is set where a brief that large is a signal about the goal rather than a limit
 * anybody is expected to hit.
 *
 * **Characters, not tokens, and that is an approximation stated as one.** No tokenizer is
 * available on this seam — the brief is built here and tokenised inside whichever provider
 * the round's harness is pointed at, under a vocabulary this process does not have. A
 * character budget is honest about being an estimate; a "token" count computed from a
 * guessed ratio would be an estimate wearing a precise name.
 */
export const DEFAULT_GOAL_BRIEFING_MAX_CHARS: number = literalDefault(
  "goalBriefingMaxChars",
);

/**
 * The most a briefing handed to an agent as a tool's answer may be, in characters (ST3c,
 * item 9): a planner stage's `read_task` and a goal agent's `get_goal_briefing`.
 *
 * **Why this figure.** Claude Code writes a tool answer of more than 50,000 characters to a
 * file and gives the model a 2,000-character preview of it (`R0 = 50000`, the bundled CLI of
 * `@anthropic-ai/claude-agent-sdk` 0.3.310; measured in ST3a: a 71.6 KB `read_task` came as a
 * preview, a 30 KB one whole). A planner that read a preview planned from the goal's first
 * lines and missed everything after them. The answer is JSON — the briefing's newlines
 * escaped, inside the stage brief's own words and, for a challenger, the earlier stages'
 * drafts — so the briefing keeps 14,000 characters below the line for those. (A planner's
 * task no longer lists the intents beside the briefing: ST3c fix 1, RV-9.)
 *
 * **What gives way.** Only the lists that grow with the goal — the observation index, the
 * open questions and the intents — and only when the rest does not fit beside them: each
 * lists the entries that matter most to a planner and counts the rest, naming the read
 * that lists every one ({@link fitLists}). The 320,000-character ceiling still refuses
 * what is left.
 */
export const TASK_BRIEFING_MAX_CHARS = 36_000;

/**
 * No goal to build a briefing for.
 *
 * Tagged and distinct from the store's own failures, for `BriefingError`'s reason: "this
 * goal does not exist" is a different thing for a caller to handle than "SQLite is
 * unavailable" or "a stored row no longer decodes". One reason today, in a literal union
 * so a second one is an additive change.
 */
export class GoalBriefingError extends Schema.TaggedError<GoalBriefingError>()(
  "GoalBriefingError",
  { reason: Schema.Literals(["unknown_goal"]), goalId: Schema.String },
) {
  override get message(): string {
    return `${this.reason}: ${this.goalId}`;
  }
}

/**
 * The goal's briefing would exceed the ceiling, so none was built.
 *
 * Its own error rather than a reason on {@link GoalBriefingError} because it carries two
 * numbers that the other has no meaning for. Both are on it deliberately: a refusal that
 * said only "too large" would leave an operator with no way to tell a goal that is twice
 * the ceiling from one that is a hundred characters over.
 *
 * **Nothing partial comes back with it.** The briefing was rendered in full to measure it
 * and is then discarded; a caller cannot reach a shortened version of it through this
 * error, because a shortened brief is the thing ruling 3 exists to prevent.
 */
export class GoalBriefingTooLarge extends Schema.TaggedError<GoalBriefingTooLarge>()(
  "GoalBriefingTooLarge",
  {
    goalId: Schema.String,
    /** The rendered length, in characters. */
    sizeChars: Schema.Int,
    /** The ceiling in force when it was measured. */
    maxChars: Schema.Int,
  },
) {
  override get message(): string {
    return `goal briefing for ${this.goalId} is ${String(this.sizeChars)} characters, over the ${String(this.maxChars)}-character ceiling`;
  }
}

/**
 * A built briefing and the exact text it renders to.
 *
 * Both, because rendering 300 000 characters a second time to recover either half would be
 * wasteful: a planner round is prompted with `rendered`, and the structure is what a
 * host-side reader takes its scalars and provenance from. **The browser is not one of those
 * readers** — `GoalBriefingView` deliberately does not put the structured briefing on the
 * wire, so the route maps the few fields a panel has to check and ships `rendered`.
 *
 * The two halves cannot disagree: `rendered.length === briefing.sizeChars` and
 * `renderGoalBriefing(briefing) === rendered`, both asserted in this module's tests.
 */
export interface PreparedGoalBriefing {
  readonly briefing: GoalBriefing;
  /** The text a planner round receives, rendered once. */
  readonly rendered: string;
  /**
   * The same briefing with the challengers' opening, when the caller passed one: what a
   * round's challenger stages receive. Measured against the same ceiling.
   */
  readonly challengerRendered?: string;
  /**
   * The same briefing with its execution contexts as they stand now, for a round's stage: the
   * rest of it stays as the round opened, but a proof the operator dismissed or withdrew
   * meanwhile must not be read as standing by the next stage. Undefined when it would no
   * longer fit.
   */
  readonly withContexts: (
    contexts: GoalBriefing["contexts"],
  ) => { readonly main: string; readonly challenger: string } | undefined;
}

/** A target's execution contexts as a goal's briefing carries them, or undefined for none. */
export const briefedContexts = Effect.fnUntraced(function* (
  store: ObservationStore["Service"],
  targetId: string,
  goalId: string,
) {
  const contexts = yield* readContexts(store, targetId, goalId);
  return contexts.length === 0
    ? undefined
    : { total: contexts.length, lines: contextLines(contexts) };
});

/** A briefing with other contexts, or with none. */
const withTheseContexts = (
  { contexts: _, ...briefing }: GoalBriefing,
  contexts: GoalBriefing["contexts"],
): GoalBriefing =>
  contexts === undefined ? briefing : { ...briefing, contexts };

/** How the brief names a result that holds its intent open: never by an observation id. */
export const HELD_RESULT = "the result its worker ended with";

/** "X has not been checked", for one held claim or several. */
const notChecked = (held: readonly string[]): string =>
  `${held.join(", ")} ${held.length === 1 ? "has" : "have"} not been checked by the triager (triage pending)`;

const briefingIntent = (
  intent: StoredIntent,
  roundNumbers: ReadonlyMap<string, number>,
  /** Its attempts' own ends (bug-forge C3), oldest first. */
  ends: readonly WorkerEnd[] = [],
  /** Why it is inconclusive (findings loop F1), when its worker's end named a reason. */
  inconclusiveReason?: InconclusiveReason,
  /** Its positives nobody has checked yet (findings loop F4). */
  triagePending: readonly string[] = [],
  /** Where a non-exploration intent stands (findings loop F5); none for exploration. */
  result?: IntentResultView,
  /** The surface nodes it names, by path (surface tree ST2). */
  nodes: readonly string[] = [],
): GoalBriefingIntent => ({
  // Whose refusals left it without an answer (round workerfb1).
  ...(intent.refusedWorkers.length === 0
    ? {}
    : {
        refusedWorkers: intent.refusedWorkers.map(
          (each) =>
            `worker ${String(each.index + 1)} (${each.attemptId}): ${refusedWorkerWords(each)}`,
        ),
      }),
  ...(triagePending.length === 0 ? {} : { triagePending }),
  ...(nodes.length === 0 ? {} : { nodes }),
  // Its kind and what the kind carries, only for one the briefing folds (F5).
  ...(intent.kind === "exploration" ? {} : { kind: intent.kind }),
  ...(result === undefined ? {} : { result }),
  ...(intent.linkedIntentIds.length === 0
    ? {}
    : { linkedIntentIds: intent.linkedIntentIds }),
  ...(intent.statement === null ? {} : { statement: intent.statement }),
  intentId: intent.intentId,
  question: intent.question,
  status: intent.status,
  anchoredTo: intent.anchoredTo,
  addressesDimension: intent.addressesDimension,
  ...(intent.status === "closed_by_planner" && intent.closure !== null
    ? {
        closure: {
          roundNumber: roundNumbers.get(intent.closure.roundId) ?? null,
          attemptIds: intent.closure.attemptIds,
          conditions: intent.closure.conditions,
          reason: intent.closure.reason,
        },
      }
    : {}),
  ...(intent.status === "rejected" && intent.rejection !== null
    ? {
        rejectionReason: intent.rejection.reason,
        // Who, when it was not the operator (round yolo1).
        ...(intent.rejection.by === undefined
          ? {}
          : { rejectedBy: rejectedByWords(intent.rejection) }),
      }
    : {}),
  // A declined proposal and a side-quest (findings loop F8b).
  ...(isDeclinedProposal(intent) ? { declined: true as const } : {}),
  ...(isSideQuest(intent)
    ? { sideQuest: { why: intent.promotion?.approvalReason ?? "" } }
    : {}),
  ...(OUTCOME_LABEL[intent.status] !== undefined && ends.length > 0
    ? { workerEnds: ends }
    : {}),
  ...(inconclusiveReason === undefined ? {} : { inconclusiveReason }),
});

/** One worker's own end of its attempt, as a completed intent lists it. */
interface WorkerEnd {
  readonly attemptId: string;
  readonly verdict: string | null;
  readonly inconclusiveReason?: InconclusiveReason;
  /** Its model refused part of the test: what, and that its end is no answer. */
  readonly refused?: string;
  /** The constraint an end `constraint_prohibited` named. */
  readonly constraintId?: string;
  /** It ended before the operator last resumed the goal, who has seen to it since. */
  readonly beforeResume?: true;
  readonly reason: string;
}

/** The completed outcomes the briefing labels (A9 H5). */
const OUTCOME_LABEL: Readonly<Record<string, string>> = {
  completed_positive: "Positive",
  completed_inconclusive: "Inconclusive",
  completed_negative: "Negative",
};

/**
 * Builds the briefing for one goal, or refuses.
 *
 * `maxChars` is the ceiling, defaulting to {@link DEFAULT_GOAL_BRIEFING_MAX_CHARS};
 * `main.ts` passes what `GOAL_BRIEFING_MAX_CHARS` says. The order of operations is the
 * ruling: assemble everything, render it, measure the text, and only then decide whether
 * to hand it over. Past the ceiling the Briefing tab's form lists every intent on one short
 * line and leaves nothing out ({@link overCeilingForm}, ST4b item 3); over that too, it is
 * fitted to the ceiling as below (fix 1, RV-L1), and refused only when even that is over.
 * One handed to an agent as a tool's answer (`fitChars`, ST3c item 9) may list
 * part of its observation index and its open questions — never silently: each list counts
 * what it left out and names the read that lists every one ({@link fitLists}).
 *
 * The four goal-scoped store reads are each one statement over the whole goal rather than
 * the `*ForIntent` reads in a loop. **That is an assembly choice, not a correctness one**:
 * those siblings select by the raising side too, so concatenating them over a goal would
 * find the same rows, including a dimension declared by a sibling intent. What this buys is
 * four statements instead of N + 1, one ascending sequence instead of N groups, and one
 * `openQuestionsOf` pass over a complete set instead of a merge in the caller — the block
 * comment above those reads in `persistence/store.ts` sets it out.
 *
 * **It does not check which target the goal belongs to, and does not claim to.** A goal id
 * is resolved against whichever file the `ObservationStore` in context has open, and the
 * briefing reports the `target_id` the row carries. Deciding that a request may read this
 * goal is the caller's: `http/browserApi.ts` compares the row's target against the one it
 * opened and answers `GoalNotFound` otherwise, which is what the sibling goal routes do.
 *
 * `openQuestionsOf` is shared with the intent briefing and needs nothing special here:
 * its `includedIds` defaults to every observation it was handed, which for a goal briefing
 * is every observation the goal has. So `includedInBriefing` is true for all of them, and
 * false only for an addressing observation from outside the goal — which is the honest
 * answer, since that observation's record genuinely is not below.
 */
export const buildGoalBriefing = Effect.fn("buildGoalBriefing")(function* (
  goalId: string,
  maxChars = DEFAULT_GOAL_BRIEFING_MAX_CHARS,
  options: {
    /**
     * Why the round started and what changed, rendered (a round's stage), or what changed
     * alone (the Briefing tab): printed after the goal. Counted against the ceiling.
     */
    readonly opening?: string | undefined;
    /**
     * A round's challenger opening (goal port G2 fix 1): the briefing is rendered with it
     * too, as `challengerRendered`, and the ceiling refuses when either text is over it.
     */
    readonly challengerOpening?: string | undefined;
    /**
     * How "Running now" is printed (surface tree ST3b-1): `lines` for a round's creative
     * stages — one line a running intent, the control detail being the butler's — and
     * `detail`, the default, for everybody else.
     */
    readonly running?: RunningForm | undefined;
    /**
     * List only these waiting notes: a round's own set, fixed when it opened, when its
     * briefing is built again after its butler ran — a note sent since is the next
     * round's, and this round cannot resolve it. Absent: every waiting note.
     */
    readonly noteIds?: ReadonlySet<string> | undefined;
    /**
     * The round's butler did not finish (surface tree ST3b-2, O1): its notes are listed
     * as waiting for the next round's butler, not as ones to resolve — the store refuses
     * the main agent's `resolve_planner_note` in that round.
     */
    readonly notesWait?: boolean | undefined;
    /**
     * Fit the briefing to this many characters (ST3c, item 9): {@link TASK_BRIEFING_MAX_CHARS}
     * for one handed to an agent as a tool's answer. Absent: every entry is listed, as the
     * Briefing tab shows it.
     */
    readonly fitChars?: number | undefined;
  } = {},
) {
  const store = yield* ObservationStore;
  const goal = yield* store.loadGoal(goalId);
  if (goal === undefined) {
    return yield* new GoalBriefingError({ reason: "unknown_goal", goalId });
  }
  const intents = yield* store.intentsForGoal(goalId);
  const all = yield* store.observationsForGoal(goalId);
  const dimensions = yield* store.dimensionsForGoal(goalId);
  const links = yield* store.dimensionLinksForGoal(goalId);
  const schedules = yield* store.dimensionSchedulesForGoal(goalId);
  const sequence = yield* store.currentSequence;
  // The planner channels (goal-loop slice 4b): what rounds asked the operator, and the notes
  // waiting — the set a round started on this briefing takes. The notes are printed through
  // the target's own "Planner notes" brief.
  const operatorQuestions = yield* store.briefingQuestions(goalId);
  // The target's findings (findings loop F6a): every goal's brief lists them all.
  const findings = yield* store.findingSummaries(goal.targetId);
  const waitingNotes = yield* store.waitingNotes(goalId);
  const noteIds = options.noteIds;
  const operatorNotes =
    noteIds === undefined
      ? waitingNotes
      : waitingNotes.filter((note) => noteIds.has(note.noteId));
  const notesSection =
    operatorNotes.length === 0
      ? ""
      : plannerNotesSection(
          yield* briefText(store, goal.targetId, "planner-notes"),
          operatorNotes,
          { waitForButler: options.notesWait },
        );
  // Each round's place in the goal, for a closed intent's "closed in round N".
  const rounds = yield* store.roundsForGoal(goalId);
  const roundNumbers = new Map(
    [...rounds]
      .reverse()
      .map((round, index) => [round.roundId, index + 1] as const),
  );

  // The query already orders by sequence; sorted again here so that "ascending by
  // sequence", which is what makes a later briefing an extension of an earlier one, is a
  // property of this module rather than of a statement somebody could reorder.
  const observations = [...all].sort(
    (a: Observation, b: Observation) => a.sequence - b.sequence,
  );

  // The goal's attempts running now, as this process watches them (goal-loop slice 5a).
  const watched = yield* Effect.serviceOption(WorkerActivity);
  const activities = Option.isNone(watched)
    ? []
    : yield* watched.value.forGoal(goalId);
  const steers =
    activities.length === 0 ? [] : yield* store.attemptSteersForGoal(goalId);
  const runningNow: RunningAttemptBrief[] = [];
  for (const entry of activities) {
    const row = yield* store.loadAttempt(entry.attemptId, goal.targetId);
    if (row === undefined || row.status !== "running") continue;
    runningNow.push({
      attemptId: entry.attemptId,
      intentId: entry.intentId,
      question:
        intents.find((intent) => intent.intentId === entry.intentId)
          ?.question ?? "",
      worker: pillText(attemptPill(row)),
      startedAt: entry.startedAt,
      toolCalls: entry.toolCalls,
      observations: observations
        .filter(
          (observation) => observation.provenance.attemptId === entry.attemptId,
        )
        .map((observation) => ({
          observationId: observation.observationId,
          outcome: observation.outcome,
          ...(observation.inconclusiveReason === undefined
            ? {}
            : { inconclusiveReason: observation.inconclusiveReason }),
          testedClaim: observation.testedClaim,
        })),
      lastActions: entry.lastActions,
      steers: steers
        .filter((steer) => steer.attemptId === entry.attemptId)
        .map((steer) => ({ roundId: steer.roundId, message: steer.message })),
    });
  }

  // The goal's observations and those of the goals it reads (surface tree ST4), at the same
  // level as its own.
  const readable = yield* readableObservations(store, goalId);

  // The in-scope endpoints no observation it reads linked as tested (goal port G1; ST4 fix
  // 1, RV-M1: a linked goal's count as its own). Only once there is an observation (goal
  // port G2): on an empty goal the list was all the briefing had, and a planner built its
  // first intent from it (G1 review).
  const estate =
    readable.observations.length === 0
      ? []
      : yield* store.assetsWithScope(goal.targetId);
  const tested = new Set<string>();
  for (const each of readable.goals)
    for (const assetId of yield* store.testedAssetsForGoal(each))
      tested.add(assetId);
  const inScope = estate.filter(
    (entry) => entry.asset.kind === "endpoint" && entry.scope.state === "in",
  );
  const untested = inScope.filter((entry) => !tested.has(entry.asset.id));
  const untestedEndpoints =
    inScope.length === 0
      ? undefined
      : {
          inScope: inScope.length,
          shown: untested.slice(0, UNTESTED_ENDPOINTS_SHOWN).map((entry) => ({
            assetId: entry.asset.id,
            identity: entry.asset.identity,
          })),
          more: Math.max(0, untested.length - UNTESTED_ENDPOINTS_SHOWN),
        };

  const changed = yield* store.whatChangedSince(goalId);
  // Each observation's line (thin briefing 2): what supersedes it, its flow, and whether it
  // landed since the previous round — the "what changed" block's own read.
  // How its workers ended their attempts (bug-forge C3, end_attempt), per intent.
  const ended = new Map<string, WorkerEnd[]>();
  const lastResumedAt = changed.lastResumedAt ?? 0;
  // Every attempt's end as the intent's own reason is read from (findings loop F1).
  const attemptEnds = new Map<string, AttemptEndForReason[]>();
  // Every attempt's end as a non-exploration intent's result is read from (F5).
  const attemptFacts = new Map<string, AttemptEndFacts[]>();
  for (const row of yield* store.attemptsForGoal(goalId)) {
    attemptFacts.set(row.intent_id, [
      ...(attemptFacts.get(row.intent_id) ?? []),
      attemptEndFacts(row),
    ]);
    const all = attemptEnds.get(row.intent_id) ?? [];
    all.push(attemptEndFacts(row));
    attemptEnds.set(row.intent_id, all);
    const refused = refusedWorkerOf(row);
    if (row.end_at === null && refused === null) continue;
    const list = ended.get(row.intent_id) ?? [];
    list.push({
      attemptId: row.id,
      verdict: row.end_verdict,
      ...(row.end_inconclusive_reason === null
        ? {}
        : { inconclusiveReason: row.end_inconclusive_reason }),
      ...(row.end_constraint_id === null
        ? {}
        : { constraintId: row.end_constraint_id }),
      ...((row.end_at ?? row.ended_at ?? row.started_at) <= lastResumedAt
        ? { beforeResume: true as const }
        : {}),
      ...(refused === null ? {} : { refused: refusalLine(refused) }),
      reason: row.end_reason ?? "",
    });
    ended.set(row.intent_id, list);
  }
  // The positives nobody has checked yet (findings loop F4): pending, or with the triager.
  const unchecked = (yield* store.triagesForGoal(goalId)).filter(
    (claim) =>
      claim.uncheckedAt === null &&
      (claim.status === "pending" || claim.status === "running"),
  );
  // The nodes each intent names (surface tree ST2), by path as the tree stands now.
  const intentNodes = yield* store.intentNodesForGoal(goalId);
  const briefedIntents = intents.map((intent) => {
    const held = unchecked.filter(
      (claim) => claim.intentId === intent.intentId,
    );
    return briefingIntent(
      intent,
      roundNumbers,
      ended.get(intent.intentId),
      intentInconclusiveReason(
        intent.status,
        attemptEnds.get(intent.intentId) ?? [],
      ),
      // A result is named as the result: the observation its row rests on was checked
      // and is valid, and the brief must not say otherwise (F5 review 1, L1).
      held.map((claim) =>
        claim.subject === "result"
          ? HELD_RESULT
          : (claim.observationId ?? claim.triageId),
      ),
      // One derivation, shared with read_intent and the browser (`intentResult.ts`).
      intentResultOf({
        kind: intent.kind,
        status: intent.status,
        attempts: attemptFacts.get(intent.intentId) ?? [],
        positives: observations
          .filter(
            (observation) =>
              observation.provenance.intentId === intent.intentId &&
              countedOutcome(observation) === "positive",
          )
          .map((observation) => ({
            observationId: observation.observationId,
            attemptId: observation.provenance.attemptId,
          })),
        triagePending: held.length > 0,
      }),
      intentNodes.get(intent.intentId),
    );
  });
  // Where path segments may be values of one kind (round graphids): the butler's to judge.
  const mergePlaces = yield* store.mergePlaces(goal.targetId);
  // The target's constraints (surface tree ST3b-2): the approved ones for every stage, and
  // this goal's unjudged proposals and each running attempt's set for its butler.
  const stored = yield* store.constraintsForButler(goal.targetId, goalId);
  const constraints: BriefedConstraints | undefined =
    stored.approved.length === 0 && stored.pending.length === 0
      ? undefined
      : {
          approved: stored.approved,
          pending: stored.pending.map((each) => ({
            id: each.id,
            kind: each.kind,
            rule: each.rule,
            nodePath: each.nodePath,
            why: each.why,
            attemptId: each.attemptId,
            intentId: each.intentId,
            evidence: each.evidence.map((cited) =>
              cited.kind === "observation" ? cited.ref : `request ${cited.ref}`,
            ),
          })),
          given: stored.running.map((each) => ({
            attemptId: each.attemptId,
            intentId: each.intentId,
            constraintIds: each.given,
          })),
        };
  // Where the surface tree puts the assets, and the operations declared on them (surface
  // tree ST1): the one place a template is decided, read here and not inferred again.
  //
  // With the observations of the goals this one reads (surface tree ST4), at the same level
  // as its own: one index, superseding judged over all of it, each other goal's line naming
  // its goal. One of theirs is new by the same boundary as the goal's own.
  const context = yield* readableContext(store, readable.goals);
  const boundary = changed.since?.briefedAtSequence ?? 0;
  const index = briefedObservations({
    observations: readable.observations,
    intents: [
      ...briefedIntents,
      ...context.intents.filter(
        (intent) =>
          !briefedIntents.some((own) => own.intentId === intent.intentId),
      ),
    ],
    sinceLastRound: new Set([
      ...changed.observations.map((observation) => observation.observationId),
      ...readable.observations
        .filter(
          (observation) =>
            readable.goalOf.has(observation.observationId) &&
            observation.sequence > boundary,
        )
        .map((observation) => observation.observationId),
    ]),
    usedBy: context.usedBy,
    surface: context.surface,
    goalOf: readable.goalOf,
  });

  // The order the waiting intents start in (round intentorder): dispatch's own read.
  const { waiting, order } = yield* store.runOrder(goalId);

  // What was reached through its hosts (execution contexts), as this goal reads it.
  const contexts = yield* briefedContexts(store, goal.targetId, goalId);

  const draft: GoalBriefing = {
    targetId: goal.targetId,
    goalId: goal.goalId,
    title: goal.title,
    // How it ends (round goaldef): read from the goal as it stands now, so an edit reaches
    // the next round.
    endsOnFinding: goal.endsOnFinding,
    ...(goal.positiveCriterion === null
      ? {}
      : { positiveCriterion: goal.positiveCriterion }),
    ...(goal.negativeCriterion === null
      ? {}
      : { negativeCriterion: goal.negativeCriterion }),
    preparedAtSequence: sequence,
    intents: briefedIntents,
    ...(waiting.length < 2 && order === undefined
      ? {}
      : {
          runOrder: {
            intentIds: waiting.map((each) => each.intentId),
            awaitingApproval: order?.awaitingApproval ?? [],
            roundNumber: order?.roundNumber ?? null,
            reason: order?.reason ?? null,
          },
        }),
    index,
    // The goals it reads (surface tree ST4): the side-quest rule rides with them (F8b).
    ...(readable.goals.some((each) => each !== goalId)
      ? { readsGoals: readable.goals.filter((each) => each !== goalId) }
      : {}),
    // The target's tree as this goal sees it (surface tree ST2): counts, no observation.
    structure: yield* store.surfaceStructure(goalId),
    ...(options.opening === undefined || options.opening === ""
      ? {}
      : { opening: options.opening }),
    // `includedInBriefing` is "named by its line here": every observation of the goal.
    openQuestions: openQuestionsOf(observations, dimensions, links, schedules),
    // Replaced below with the measured length. `renderGoalBriefing` does not read it —
    // see its note — so rendering the draft gives the same text as rendering the result.
    sizeChars: 0,
    operatorQuestions,
    operatorNotes,
    notesSection,
    ...(runningNow.length === 0 ? {} : { runningNow }),
    ...(constraints === undefined ? {} : { constraints }),
    ...(mergePlaces.places.length === 0 ? {} : { mergePlaces }),
    ...(untestedEndpoints === undefined ? {} : { untestedEndpoints }),
    ...(findings.length === 0 ? {} : { findings }),
    ...(contexts === undefined ? {} : { contexts }),
  };

  const form = { running: options.running ?? "detail" } as const;
  const challengerOpening = options.challengerOpening;
  const renderBoth = (briefing: GoalBriefing) => {
    const main = renderGoalBriefing(briefing, form);
    // The challengers' text is the same briefing under another opening; a round sends
    // both, so both are measured (the G2 review: it was rendered after the check,
    // unmeasured) — and fitted.
    const challenger =
      challengerOpening === undefined
        ? undefined
        : renderGoalBriefing(
            // A challenger orders nothing, so it is not told the run order.
            { ...withoutRunOrder(briefing), opening: challengerOpening },
            form,
          );
    return { main, challenger };
  };
  const longest = (briefing: GoalBriefing): number => {
    const both = renderBoth(briefing);
    return Math.max(both.main.length, both.challenger?.length ?? 0);
  };
  const prepare = (from: GoalBriefing) => {
    const fitted =
      options.fitChars === undefined
        ? overCeilingForm(from, maxChars, longest)
        : fitLists(from, options.fitChars, longest);
    const { main, challenger } = renderBoth(fitted);
    return {
      fitted,
      main,
      challenger,
      largest: Math.max(main.length, challenger?.length ?? 0),
    };
  };
  const prepared = prepare(draft);
  if (prepared.largest > maxChars) {
    return yield* new GoalBriefingTooLarge({
      goalId,
      sizeChars: prepared.largest,
      maxChars,
    });
  }
  return {
    briefing: { ...prepared.fitted, sizeChars: prepared.main.length },
    rendered: prepared.main,
    ...(prepared.challenger === undefined
      ? {}
      : { challengerRendered: prepared.challenger }),
    withContexts: (now) => {
      const again =
        JSON.stringify(now) === JSON.stringify(contexts)
          ? prepared
          : prepare(withTheseContexts(draft, now));
      return again.largest > maxChars
        ? undefined
        : { main: again.main, challenger: again.challenger ?? again.main };
    },
  } satisfies PreparedGoalBriefing;
});

const withoutRunOrder = ({
  runOrder: _,
  ...briefing
}: GoalBriefing): GoalBriefing => briefing;

/** A waiting intent's place in the run order, 1 for the next; undefined for any other. */
const runsNext = (
  runOrder: GoalBriefing["runOrder"],
  intentId: string,
): number | undefined => {
  const at = runOrder?.intentIds.indexOf(intentId) ?? -1;
  return at === -1 ? undefined : at + 1;
};

/** An intent's status, and its place when it waits to start: `open, runs_next: 2`. */
const withPlace = (
  status: string,
  runOrder: GoalBriefing["runOrder"],
  intentId: string,
): string => {
  const place = runsNext(runOrder, intentId);
  return place === undefined
    ? status
    : `${status}, runs_next: ${String(place)}`;
};

/**
 * The order a round set, in one line above the intents that carry their places (round
 * intentorder): which round and why. The intents are not listed twice, what `runs_next`
 * means is in the role protocol, and with no order set the places say it all.
 */
const runOrderLines = (
  runOrder: GoalBriefing["runOrder"],
): readonly string[] => {
  if (runOrder === undefined || runOrder.reason === null) return [];
  const waiting = runOrder.awaitingApproval;
  return [
    ``,
    `Round ${String(runOrder.roundNumber)} set the order they start in: ${oneLineClaim(runOrder.reason, ORDER_REASON_MAX)}${
      waiting.length === 0
        ? ""
        : ` Listed too, and taking ${waiting.length === 1 ? "its" : "their"} place once approved: ${waiting.join(", ")}.`
    }`,
  ];
};

/**
 * How the goal ends, under its objective (round goaldef; UAT items 5 and 7): whether it
 * ends on a finding, and each ending criterion the operator set — an empty one is left
 * out. What `record_round_disposition` checks a close against is the first line; the
 * criteria are the operator's words for the planner to judge by.
 */
const renderGoalEnding = (
  briefing: Pick<
    GoalBriefing,
    "endsOnFinding" | "positiveCriterion" | "negativeCriterion"
  >,
): readonly string[] => [
  `How this goal ends:`,
  ...goalDefinitionLines({
    endsOnFinding: briefing.endsOnFinding ?? true,
    positiveCriterion: briefing.positiveCriterion ?? null,
    negativeCriterion: briefing.negativeCriterion ?? null,
  }).map((line) => `  ${line.replaceAll("\n", "\n    ")}`),
];

/**
 * Renders a goal briefing as the text a planner round receives, in the operator's order
 * (goal port G2, thin briefing 2): the goal, why and what changed; the work; the
 * observations, one line each; the API structure; then the preparation status.
 *
 * **`sizeChars` is not read.** A number describing the length of the text it sits inside
 * would be its own fixed point. The size travels beside the text — on the briefing and in
 * the panel — so `renderGoalBriefing(draft).length` is the size of the finished briefing.
 *
 * Counts are not summarised into a verdict, for `renderBriefing`'s reason: one negative
 * observation must not read as "this goal is settled" (DECISIONS.md §4).
 */
export const renderGoalBriefing = (
  briefing: GoalBriefing,
  options: { readonly running?: RunningForm | undefined } = {},
): string => {
  const lines: string[] = [
    `# Planner briefing`,
    ``,
    `This is one goal's record, arranged by what to plan from. Every observation recorded`,
    `under the goal is named in it on one line; read_observation(observation_id) returns`,
    `its full record. There is no prior conversation to consult.`,
    ``,
    `Target: ${briefing.targetId}`,
    `Goal: ${briefing.goalId}`,
    `Objective (the broad aim, NOT settled by any single observation below):`,
    `  ${briefing.title}`,
    ...renderGoalEnding(briefing),
  ];

  // 1. Why this round started and what changed, when the caller has it.
  if (briefing.opening !== undefined && briefing.opening.trim() !== "") {
    lines.push(
      ``,
      `## Why this round started and what changed`,
      ``,
      briefing.opening.trimEnd(),
    );
  }

  // 2. The work: open questions first, then the intents and what runs.
  const indexById = new Map(
    briefing.index.map((entry) => [entry.observationId, entry] as const),
  );
  lines.push(
    ``,
    ...renderOpenQuestions(listedQuestions(briefing), {
      total: briefing.openQuestions.length,
      foldAddressedWithEvidence: true,
      // How to read them is in the reader's role protocol (thin briefing 3).
      explain: false,
      // Each question beside what its raising observation found (thin briefing B2).
      raisedByContext: (observationId) => {
        const entry = indexById.get(observationId);
        return entry === undefined
          ? undefined
          : `${outcomeOf(entry)} · ${resultOrClaim(entry)}`;
      },
    }),
  );
  /*
   * The intents, by kind (findings loop F5). An exploration intent is listed as it always
   * was, with its own completed and closed sections. Every other kind is folded to one
   * line in its kind's section: what a finding intent or a fact check came to is a result,
   * not a set of observations to plan from, and read_intent unfolds it.
   */
  // A proposed or declined side-quest is on one line in its own section (F8b), not here.
  const exploration = briefing.intents.filter(
    (intent) => isExploration(intent) && !listedAsSideQuest(intent),
  );
  if (briefing.listed?.intentIds !== undefined)
    // Fitted past its other lists (ST3c fix 1, RV-9): the intents are one list, one line each.
    lines.push(``, ...renderIntentLines(briefing, briefing.listed.intentIds));
  else {
    lines.push(
      ``,
      ...renderIntents(
        exploration,
        briefing.runOrder,
        briefing.intents.filter((intent) => !listedAsSideQuest(intent)).length,
      ),
    );
    lines.push(
      ...renderFindingIntents(
        briefing.intents,
        briefing.findings ?? [],
        briefing.runOrder,
      ),
    );
    lines.push(...renderFactChecks(briefing.intents, briefing.runOrder));
    lines.push(...renderCompleted({ ...briefing, intents: exploration }));
    lines.push(...renderClosed(exploration));
  }
  lines.push(...renderFindings(briefing.findings ?? []));
  lines.push(...renderSideQuests(briefing));
  lines.push(
    ...(options.running === "lines"
      ? renderRunningLines(briefing)
      : renderRunningNow(briefing)),
  );
  lines.push(...renderOperatorQuestions(briefing));
  lines.push(...renderOperatorNotes(briefing));

  // 3. Every observation, one line each.
  lines.push(...renderObservationIndex(briefing));

  // 4. The API structure, a lookup; then the hint.
  lines.push(
    ``,
    `## API structure`,
    ``,
    ...structureLines(briefing.structure, { briefing: true }),
  );
  lines.push(...renderContexts(briefing.contexts));
  lines.push(...renderConstraints(briefing));
  lines.push(...renderUntestedEndpoints(briefing));

  lines.push(
    ``,
    PREPARATION_HEADING,
    `Prepared from control-plane state at graph sequence ${String(briefing.preparedAtSequence)}.`,
    `This is a provenance marker, not a snapshot: the graph can be read again and may`,
    `have moved on.`,
    ``,
    briefing.listed === undefined
      ? `Observations named: ${String(briefing.index.length)}. Full records: read_observation(observation_id).`
      : `Observations named: ${String(listedObservations(briefing).length)} of ${String(briefing.index.length)}. Full records: read_observation(observation_id).`,
  );
  if (briefing.index.length === 0) {
    lines.push(
      ``,
      `Nothing has been recorded under this goal yet. The graph knows the objective and`,
      `${briefing.intents.length === 0 ? "no intents" : "the intents listed above"}, and`,
      `no evidence at all: there is no earlier finding to build on, so anything proposed`,
      `here is a first direction rather than a follow-up.`,
    );
  }
  return lines.join("\n");
};

/**
 * What was reached through the target's in-scope hosts (execution contexts), a line each.
 * Absent when nothing was.
 */
const renderContexts = (
  contexts: GoalBriefing["contexts"],
): readonly string[] =>
  contexts === undefined
    ? []
    : [
        ``,
        `## Reached through in-scope hosts (${String(contexts.total)})`,
        ``,
        `Services and files on the target's side, reached only through one of its hosts. None is an asset, and each is part of what the bug that reaches it can do. An intent about one names the surface node its way in starts at, and its ctx_… id in the question.`,
        ``,
        ...contexts.lines.map((line) => `- ${line}`),
      ];

/**
 * One observation's line (thin briefing 2): id, outcome, the actors it ran under, the
 * worker's result line — or its tested claim, labelled as the claim, when it recorded none
 * (every observation before `0022`) — its flow when it names several assets, what supersedes
 * it, and `new` when it landed since the previous round.
 */
export const observationLine = (entry: BriefedObservation): string => {
  const parts = [
    entry.observationId,
    // Another goal's, read through a link (surface tree ST4): it names its goal.
    ...(entry.goalId === undefined ? [] : [`goal ${entry.goalId}`]),
    // An inconclusive outcome with its reason (findings loop F1), when it names one.
    outcomeOf(entry),
    actorsText(entry.actors),
    entry.resultLine === null
      ? `tested claim: ${entry.claim}`
      : `result: ${entry.resultLine}`,
  ];
  if (entry.flow.length > 1) parts.push(`[flow: ${entry.flow.join(" → ")}]`);
  if (entry.supersededBy !== null)
    parts.push(`superseded by ${entry.supersededBy}`);
  // A positive nobody has checked yet (findings loop F4): it holds its intent open.
  if (entry.triagePending !== undefined)
    parts.push(
      `triage pending${entry.triagePending === null ? "" : ` (${TRIAGE_CAUSE_LABELS[entry.triagePending].toLowerCase()})`}`,
    );
  // Its own attempt's result check was dismissed over a request it cites (F5 review 1,
  // L8 / M3): not settled, whatever its own triage said.
  if (entry.contested === true) parts.push(CONTESTED_MARK);
  // A finding intent built on its intent (findings loop F5): the lead was taken up.
  if (entry.usedBy !== undefined && entry.usedBy.length > 0)
    parts.push(`→ ${entry.usedBy.join(", ")}`);
  if (entry.isNew) parts.push("new");
  return `- ${parts.join(" · ")}`;
};

/**
 * How much of an observation's interpretation a node read's line carries (Follow-ups G,
 * ST5b F2), in code points; longer ones are cut at a word with an ellipsis.
 */
export const NODE_LINE_INTERPRETATION_MAX = 160;

/**
 * Every observation of a goal as the briefing names it — one line each, by observation id
 * (surface tree ST2) — each with the start of its interpretation (Follow-ups G, ST5b F2):
 * what the node reads return, so an observation reads the same on its node as in the
 * planner's briefing, superseding and flows included. Nothing is `new` here: a read's own
 * cursor says what is new to its reader. The line is without the list's leading dash. A worker that reads only
 * node lines never saw what an observation's worker read into it — K1's "it answers only
 * requests that carry the header X-Shop-Client: web" explained the "unknown operation" another
 * line reported, and Sonnet workers that read the node retried without it. The start of every
 * interpretation, cut at {@link NODE_LINE_INTERPRETATION_MAX}, on one line; the briefing's own
 * lines are unchanged.
 */
export const goalObservationReads = (
  store: ObservationStore["Service"],
  goalId: string,
) =>
  Effect.gen(function* () {
    // With the goals it reads (surface tree ST4), superseding judged over that set.
    const { index, readable } = yield* readableIndex(store, goalId);
    const interpretations = new Map(
      readable.observations.map((observation) => [
        observation.observationId,
        observation.interpretation,
      ]),
    );
    return new Map(
      index.map((entry) => [
        entry.observationId,
        {
          line: observationLine(entry).slice(2),
          interpretation: oneLineClaim(
            interpretations.get(entry.observationId) ?? "",
            NODE_LINE_INTERPRETATION_MAX,
          ),
        },
      ]),
    );
  });

/** Whether an intent is the kind the briefing's own sections are written for. */
const isExploration = (intent: GoalBriefingIntent): boolean =>
  (intent.kind ?? "exploration") === "exploration";

/** A folded intent's line: `- <id> · <where it stands> — <its words>`. */
const foldedLine = (
  intent: GoalBriefingIntent,
  words: string,
  runOrder: GoalBriefing["runOrder"],
): string =>
  `- ${intent.intentId} · ${withPlace(
    intent.result === undefined || intent.kind === undefined
      ? intent.status
      : intentResultPhrase(intent.kind, intent.result),
    runOrder,
    intent.intentId,
  )} — ${oneLineClaim(words, 300)}`;

/** Which round closed an intent, and on what: a withdrawal may cite no attempt. */
const closedWords = (
  closure: NonNullable<GoalBriefingIntent["closure"]>,
): string => {
  const round =
    closure.roundNumber === null
      ? ""
      : ` in round ${String(closure.roundNumber)}`;
  const cited = closure.attemptIds.join(", ");
  // A closed draft always names the conditions it was tested under; a withdrawn intent
  // never does (round intentorder).
  return closure.conditions === ""
    ? `Withdrawn${round} before it started${cited === "" ? "" : `, citing attempts ${cited}`}`
    : `Closed${round}, citing attempts ${cited}: ${oneLineClaim(closure.conditions)}`;
};

/** Under a folded intent a round withdrew: which round, and why. */
const withdrawnLines = (intent: GoalBriefingIntent): readonly string[] =>
  intent.closure === undefined
    ? []
    : [
        `  ${closedWords(intent.closure)}. Reason: ${oneLineClaim(intent.closure.reason, CLOSURE_REASON_LINE_MAX)}`,
      ];

/**
 * The goal's finding intents, one line each (findings loop F5): the claim, where it stands
 * in a finding intent's own words — never Negative, which is an exploration's word — and
 * what backs it. A *not confirmed* says how many workers reached it: one "no" is weaker
 * than three. Absent when the goal has none.
 *
 * A confirmed finding intent names the positive observations it rests on, and the finding
 * each confirmation stored with its report's state (findings loop F6a): one per confirmation,
 * so a reopened and reconfirmed intent names two. Verification is not shown (v2).
 */
const renderFindingIntents = (
  intents: readonly GoalBriefingIntent[],
  stored: readonly FindingSummary[],
  runOrder: GoalBriefing["runOrder"],
): readonly string[] => {
  const findings = intents.filter((intent) => intent.kind === "finding");
  if (findings.length === 0) return [];
  const lines: string[] = [
    ``,
    `## Finding intents (${String(findings.length)})`,
    ``,
    `Each is a claim checked against markers declared up front; read_intent(intent_id) gives its markers, its workers' results and its observations.`,
    ``,
  ];
  for (const intent of findings) {
    const backing =
      intent.result?.state === "confirmed" &&
      intent.result.observationIds.length > 0
        ? ` · confirmed by ${intent.result.observationIds.join(", ")}`
        : "";
    const own = stored.filter(
      (finding) => finding.sourceIntent.intentId === intent.intentId,
    );
    const named =
      own.length === 0
        ? ""
        : ` → ${own
            .map(
              (finding) =>
                `${finding.findingId}, ${finding.withdrawnAt === null ? SHORT_REPORT_WORDS[finding.report.state] : "withdrawn by the operator"}`,
            )
            .join("; ")}`;
    lines.push(
      `${foldedLine(intent, intent.question, runOrder)}${backing}${named}${
        intent.linkedIntentIds === undefined ||
        intent.linkedIntentIds.length === 0
          ? ""
          : ` · built on ${intent.linkedIntentIds.join(", ")}`
      }`,
      ...withdrawnLines(intent),
    );
    if (intent.rejectionReason !== undefined)
      lines.push(
        `  rejected by ${intent.rejectedBy ?? "the operator"}: ${oneLineClaim(intent.rejectionReason, 300)}`,
      );
    if (intent.triagePending !== undefined)
      lines.push(
        `  held open: ${notChecked(intent.triagePending)}. It reaches no result until the operator settles that; do not plan a retest of it meanwhile.`,
      );
    lines.push(...refusedIntentLines(intent));
  }
  return lines;
};

/** A report's state in the fewest words, for a finding intent's line: its finding's line has the rest. */
const SHORT_REPORT_WORDS = {
  none: "no report yet",
  current: "report current",
  stale: "report behind",
} as const;

/** The most findings a brief lists; the older rest are counted, with the read that lists them. */
export const FINDINGS_IN_BRIEF = 30;

/**
 * The target's findings, one index line each (findings loop F6a): what every goal's finding
 * intents confirmed, withdrawn ones included with the operator's reason, so no goal pursues
 * a withdrawn one again. The newest {@link FINDINGS_IN_BRIEF}; the older rest are counted.
 * Absent when the target has none.
 */
const renderFindings = (
  findings: readonly FindingSummary[],
): readonly string[] => {
  if (findings.length === 0) return [];
  const shown = findings.slice(-FINDINGS_IN_BRIEF);
  const older = findings.length - shown.length;
  return [
    ``,
    `## Findings (${String(findings.length)})`,
    ``,
    `What finding intents confirmed on this target, from any goal; rN is a finding's current revision. A finding the operator withdrew stays listed with the reason: do not pursue it again. read_finding(finding_id) reads one whole.`,
    ``,
    ...shown.map(findingIndexLine),
    ...(older === 0
      ? []
      : [
          `- ${String(older)} older finding${older === 1 ? " is" : "s are"} not listed here: list_findings lists every one.`,
        ]),
  ];
};

/**
 * The goal's fact checks, one line each (findings loop F5): the statement, and what came of
 * checking it. *Checked: not confirmed* is not a refutation: the statement stands where it
 * stood. Absent when the goal has none.
 *
 * A check's result is the statement's, not an observation's. Once the planner is shown
 * pending facts (F2b) the same result moves there — a confirmed fact into the approved
 * facts, an unconfirmed one beside the pending fact — and this section goes.
 */
const renderFactChecks = (
  intents: readonly GoalBriefingIntent[],
  runOrder: GoalBriefing["runOrder"],
): readonly string[] => {
  const checks = intents.filter((intent) => intent.kind === "fact_check");
  if (checks.length === 0) return [];
  const lines: string[] = [
    ``,
    `## Fact checks (${String(checks.length)})`,
    ``,
    `Each is one statement about the target a worker checked; read_intent(intent_id) gives the check. A confirmed statement is told to no agent by itself: a fact is the operator's word.`,
    ``,
  ];
  for (const intent of checks) {
    lines.push(
      foldedLine(intent, intent.statement ?? intent.question, runOrder),
      ...withdrawnLines(intent),
    );
    if (intent.rejectionReason !== undefined)
      lines.push(
        `  rejected by ${intent.rejectedBy ?? "the operator"}: ${oneLineClaim(intent.rejectionReason, 300)}`,
      );
    if (intent.triagePending !== undefined)
      lines.push(
        `  held open: ${notChecked(intent.triagePending)}. It reaches no result until the operator settles that.`,
      );
    lines.push(...refusedIntentLines(intent));
  }
  return lines;
};

/** The longest planner closure reason a later round reads before it is cut (D review M1). */
export const CLOSURE_REASON_LINE_MAX = 1000;

/**
 * The longest reason a run order carries (round intentorder): one for the list, printed
 * above the intents in every later brief and in the operator's Intents tab.
 */
export const ORDER_REASON_MAX = 500;

/**
 * What an open question's raising observation found (thin briefing B2): the worker's result
 * line, or the tested claim labelled as the claim when none was recorded, each on one line
 * cut with {@link oneLineClaim}.
 */
const resultOrClaim = (entry: BriefedObservation): string =>
  entry.resultLine === null
    ? `tested claim: ${oneLineClaim(entry.claim)}`
    : `result: ${oneLineClaim(entry.resultLine)}`;

/** Every observation of the goal, ascending by sequence, one line each (thin briefing 2). */
const renderObservationIndex = (briefing: GoalBriefing): readonly string[] => {
  const shown = listedObservations(briefing);
  const total = briefing.index.length;
  const lines: string[] = [
    ``,
    `## Observations (${
      shown.length === total
        ? String(total)
        : `${String(total)}; ${String(shown.length)} listed here`
    })`,
    ``,
  ];
  if (total === 0) lines.push(`- none recorded yet`);
  // What a linked goal's line means, once, when there is one (ST4b, RV2-N1).
  if (shown.some((entry) => entry.goalId !== undefined))
    lines.push(LINKED_GOAL_LINE, ``);
  // The side-quest rule (findings loop F8b), whenever the goal reads another: beside what it
  // reads from them, whether or not one of their lines is listed.
  if ((briefing.readsGoals ?? []).length > 0) lines.push(SIDE_QUEST_RULE, ``);
  for (const entry of shown) lines.push(observationLine(entry));
  if (shown.length < total)
    lines.push(``, leftOutLine(total - shown.length, "observation"));
  return lines;
};

/** The observations the index lists: all of them unless the briefing was fitted. */
const listedObservations = (
  briefing: GoalBriefing,
): readonly BriefedObservation[] => {
  const ids = briefing.listed?.observationIds;
  if (ids === undefined) return briefing.index;
  const keep = new Set(ids);
  return briefing.index.filter((entry) => keep.has(entry.observationId));
};

/** The open questions the briefing lists: all of them unless it was fitted. */
const listedQuestions = (briefing: GoalBriefing): readonly OpenQuestion[] => {
  const addresses = briefing.listed?.questionAddresses;
  if (addresses === undefined) return briefing.openQuestions;
  const keep = new Set(addresses);
  return briefing.openQuestions.filter((question) =>
    keep.has(question.address),
  );
};

/**
 * Whether an intent is listed under Side-quests (findings loop F8b): a side-quest still
 * proposed, or declined. An approved one is an ordinary intent, listed with the others —
 * and so is one rejected after it was approved.
 */
const listedAsSideQuest = (intent: GoalBriefingIntent): boolean =>
  intent.sideQuest !== undefined &&
  (intent.status === "proposed" || intent.declined === true);

/**
 * The side-quests the main agent proposed (findings loop F8b, item 4): every proposed and
 * every declined one on **one line**, the declined with the operator's reason, so no round
 * proposes one again. Fitted with the intents: a briefing whose intents are one list lists
 * the side-quests that list keeps ({@link fitLists} ranks them with the intents) and counts
 * the rest with the read that lists them. Absent when there is none.
 */
const renderSideQuests = (briefing: GoalBriefing): readonly string[] => {
  const all = briefing.intents.filter(listedAsSideQuest);
  if (all.length === 0) return [];
  const ids = briefing.listed?.intentIds;
  const shown =
    ids === undefined
      ? all
      : ids.flatMap((id) => all.filter((intent) => intent.intentId === id));
  const lines: string[] = [
    ``,
    `## Side-quests (${
      shown.length === all.length
        ? String(all.length)
        : `${String(all.length)}; ${String(shown.length)} listed here`
    })`,
    ``,
    SIDE_QUESTS_INTRO,
    ``,
    ...shown.map((intent) =>
      sideQuestLine({
        id: intent.intentId,
        question: intent.question,
        declinedReason:
          intent.declined === true
            ? (intent.rejectionReason ?? "no reason recorded")
            : undefined,
      }),
    ),
  ];
  if (shown.length < all.length)
    lines.push(``, sideQuestsLeftOutLine(all.length - shown.length));
  return lines;
};

/**
 * The goal's intents as one list, one short line each (ST3c fix 1, RV-9): a briefing fitted
 * past its other lists shows these, in this order, and counts the rest with the read that
 * lists them. Every kind and every status is in the one list: the line says which.
 */
const renderIntentLines = (
  briefing: GoalBriefing,
  ids: readonly string[],
): readonly string[] => {
  const intents = briefing.intents.filter(
    (intent) => !listedAsSideQuest(intent),
  );
  const byId = new Map(
    intents.map((intent) => [intent.intentId, intent] as const),
  );
  const shown = ids.flatMap((id) => {
    const intent = byId.get(id);
    return intent === undefined ? [] : [intent];
  });
  const total = intents.length;
  const lines: string[] = [
    `## Intents (${
      shown.length === total
        ? String(total)
        : `${String(total)}; ${String(shown.length)} listed here`
    })`,
    ``,
    `One line each, open and recent ones first: id · kind · status · node · question.`,
    ...runOrderLines(briefing.runOrder),
    ``,
  ];
  if (total === 0) lines.push(`- none created yet`);
  for (const intent of shown)
    lines.push(
      intentShortLine({
        id: intent.intentId,
        kind: intent.kind,
        status: withPlace(
          intent.refusedWorkers === undefined
            ? withInconclusiveReason(intent.status, intent.inconclusiveReason)
            : intentStatusWords({
                status: intent.status,
                promotion: null,
                rejection: null,
                refusedWorkers: intent.refusedWorkers,
              }),
          briefing.runOrder,
          intent.intentId,
        ),
        nodes: intent.nodes,
        question: intent.question,
        heldOpen: intent.triagePending !== undefined,
      }),
    );
  if (shown.length < total)
    lines.push(``, intentsLeftOutLine(total - shown.length));
  return lines;
};

/**
 * How many observations and open questions a fitted briefing lists at the least (ST3c fix 1,
 * RV-9), or every one when it has fewer: the fit never empties them to make room for the
 * intents.
 */
export const OBSERVATION_FLOOR = 30;
export const QUESTION_FLOOR = 15;

/** Open questions by what a planner most needs listed: open ones first, newest first. */
const QUESTION_RANK: Readonly<Record<OpenQuestion["status"], number>> = {
  uninvestigated: 0,
  addressedInconclusive: 1,
  scheduled: 2,
  addressedWithEvidence: 3,
};

/**
 * The Briefing tab's form past the ceiling (ST4b, item 3): every intent on one short line,
 * open and recent ones first — the form a fitted task's step 2 uses ({@link fitLists}) —
 * with every observation and every open question still listed. The briefing as it is when
 * it fits whole.
 *
 * Only the intents change form, and nothing is left out: the short lines name every intent
 * with its id, kind, status, node and question, and read_intent unfolds one. What the tab
 * refused at 320 K was the full-entry form of a goal with hundreds of intents, the part
 * that grows fastest; a planner's task never used that form past its own fit.
 *
 * **When that is over too** (ST4b fix 1, RV-L1): the briefing fitted to the ceiling as an
 * agent's is fitted to its task ({@link fitLists}) — observations and open questions cut
 * and counted, each list's cut line naming the read that lists the rest. With observations
 * the size workers write, those lists, not the intents, are what passes the ceiling: a goal
 * of 200 intents with one each was refused at 395 K. The ceiling refuses only what even
 * that form cannot fit, naming the size of the smallest form it tried.
 */
const overCeilingForm = (
  briefing: GoalBriefing,
  maxChars: number,
  measure: (briefing: GoalBriefing) => number,
): GoalBriefing => {
  if (measure(briefing) <= maxChars) return briefing;
  const short: GoalBriefing = {
    ...briefing,
    listed: {
      observationIds: briefing.index.map((entry) => entry.observationId),
      questionAddresses: briefing.openQuestions.map(
        (question) => question.address,
      ),
      intentIds: rankIntents(briefing.intents).map((intent) => intent.intentId),
    },
  };
  if (measure(short) <= maxChars) return short;
  // Refused, the smallest form tried is the one whose size the refusal names.
  return [short, fitLists(briefing, maxChars, measure)].reduce(
    (smallest, form) => (measure(form) < measure(smallest) ? form : smallest),
    briefing,
  );
};

/**
 * A briefing whose long lists are cut to fit `maxChars` (ST3c, item 9), or the briefing as
 * it was when it fits whole. `measure` is the length of the longest text it renders to.
 *
 * In three steps, each taken only when the one before cannot fit (ST3c fix 1, RV-9):
 *
 * 1. The intents as they are. The observation index and the open questions keep the same
 *    share of their entries — the largest share that fits, found by halving — and never
 *    fewer than {@link OBSERVATION_FLOOR} and {@link QUESTION_FLOOR}.
 * 2. The intents as one list, one short line each, every one listed; the two lists as in 1.
 * 3. That one list cut, open and recent ones first, to as many as fit beside the two lists
 *    at their floors.
 *
 * Each list keeps its entries by rank: an observation new since the last round first, then
 * one held open or contested, then one nothing supersedes, newest first within each; an
 * open question still open first (uninvestigated, then undecided, then scheduled, then the
 * ones addressed with evidence), newest first; an intent not concluded first, newest first.
 * Listed observations and questions keep their order. When even step 3 lists no intent and
 * does not fit, the briefing is what it is: the task's size is logged where it is read
 * (`agent/sessionTasks.ts`).
 */
export const fitLists = (
  briefing: GoalBriefing,
  maxChars: number,
  measure: (briefing: GoalBriefing) => number,
): GoalBriefing => {
  if (measure(briefing) <= maxChars) return briefing;
  const observations = briefing.index
    .map((entry, at) => ({ entry, at }))
    .sort(
      (a, b) =>
        Number(b.entry.isNew) - Number(a.entry.isNew) ||
        Number(
          b.entry.triagePending !== undefined || b.entry.contested === true,
        ) -
          Number(
            a.entry.triagePending !== undefined || a.entry.contested === true,
          ) ||
        Number(a.entry.supersededBy !== null) -
          Number(b.entry.supersededBy !== null) ||
        b.at - a.at,
    )
    .map(({ entry }) => entry.observationId);
  const questions = briefing.openQuestions
    .map((question, at) => ({ question, at }))
    .sort(
      (a, b) =>
        QUESTION_RANK[a.question.status] - QUESTION_RANK[b.question.status] ||
        b.question.raisedBy.sequence - a.question.raisedBy.sequence ||
        b.at - a.at,
    )
    .map(({ question }) => question.address);
  const intents = rankIntents(briefing.intents).map(
    (intent) => intent.intentId,
  );
  const listedWith = (share: number, intentCount?: number): GoalBriefing => ({
    ...briefing,
    listed: {
      observationIds: observations.slice(
        0,
        Math.max(OBSERVATION_FLOOR, Math.floor(observations.length * share)),
      ),
      questionAddresses: questions.slice(
        0,
        Math.max(QUESTION_FLOOR, Math.floor(questions.length * share)),
      ),
      ...(intentCount === undefined
        ? {}
        : { intentIds: intents.slice(0, intentCount) }),
    },
  });
  const fits = (fitted: GoalBriefing): boolean => measure(fitted) <= maxChars;
  // Steps 1 and 2: the largest share that fits, to one entry in a thousand of the longer list.
  for (const intentCount of [undefined, intents.length]) {
    if (!fits(listedWith(0, intentCount))) continue;
    let fitting = 0;
    let over = 1;
    const step = 1 / Math.max(1_000, observations.length, questions.length);
    while (over - fitting > step) {
      const share = (fitting + over) / 2;
      if (fits(listedWith(share, intentCount))) fitting = share;
      else over = share;
    }
    return listedWith(fitting, intentCount);
  }
  // Step 3: as many intents as fit beside the two lists at their floors.
  let fitting = 0;
  let over = intents.length;
  while (over - fitting > 1) {
    const count = Math.floor((fitting + over) / 2);
    if (fits(listedWith(0, count))) fitting = count;
    else over = count;
  }
  return listedWith(0, fitting);
};

/** "1 observation", "3 observations". */
const observationsWord = (count: number): string =>
  `${String(count)} observation${count === 1 ? "" : "s"}`;

/**
 * How many lines the API structure prints before it stops, in the briefing and in
 * `read_surface` alike (ST2 review 1, L1; review 2, F2): node lines and the lines that
 * count a level, a closing line aside.
 *
 * **A level wider than this is read in pages** (surface tree ST3a): `read_surface(path,
 * depth 1, after)` lists the nodes directly under one node, {@link STRUCTURE_MAX_LINES} a
 * page, which is what GraphQL, JSON-RPC and MCP need — a shallow tree with a `Mutation`
 * type of hundreds of fields ({@link structurePage}).
 *
 * **Known limitation (ST2 review 3, R1): the hosts sit outside the cap.** Every host is
 * listed, in both forms and in `read_surface({depth: 0})`, and the hosts are not paged. A
 * target with hundreds of hosts (a wildcard scope) gives a section of that many lines in
 * every briefing; past {@link STRUCTURE_MAX_LINES} nothing under a host is listed or
 * counted at all, and the closing line says so. The tree was designed around one host;
 * left as is by the operator (2026-12-02) and deferred to v2 — see `docs/v2-roadmap.md`
 * §7. Nothing else is outside it: an unfinished intent's node is collapsed with its level
 * like any other (the intent lists its own nodes).
 */
export const STRUCTURE_MAX_LINES = 150;

/** The API structure as it is printed. */
export interface StructureListing {
  /** The lines, each a list item. */
  readonly lines: readonly string[];
  /** How many nodes that would have a line have none: 0 when nothing was collapsed. */
  readonly leftOut: number;
}

/** One level of the structure as `read_surface(path, depth 1)` answers it. */
export interface StructurePage extends StructureListing {
  /** How many nodes are directly under the node. */
  readonly levelTotal: number;
  /** How many of them this page lists. */
  readonly returned: number;
  /** The last path listed when more follow — what the next call passes as `after`. */
  readonly nextAfter: string | null;
}

/** One node's line: its path, the goal's observations on and below it, its intents. */
const structureLineOf = (node: SurfaceStructureNode): string => {
  const parts = [
    node.path,
    // A node with questions and nothing observed says the questions (fun, R1-n1).
    ...(node.observationsBelow === 0 && node.questions > 0
      ? []
      : [
          node.observationsBelow === 0
            ? "no observations"
            : node.observationsBelow === node.observations
              ? observationsWord(node.observations)
              : node.observations === 0
                ? `no observations here, ${String(node.observationsBelow)} below`
                : `${observationsWord(node.observations)} here, ${String(node.observationsBelow)} with those below`,
        ]),
  ];
  if (node.questions > 0)
    parts.push(questionsSummary(node.questions, node.openQuestions));
  if (node.intents > 0)
    parts.push(
      `${String(node.intents)} intent${node.intents === 1 ? "" : "s"}`,
    );
  return `- ${parts.join(" · ")}`;
};

/** One node that has a line of its own in a listing, and the level under it. */
interface ShownNode {
  readonly node: SurfaceStructureNode;
  /** The shown node above it, by its place in the list; -1 for a node at the top. */
  readonly parent: number;
  /** The shown nodes under it, in tree order: with {@link more}, its level. */
  readonly under: number[];
  /** The briefing's line for what the goal has nothing on under this node, if any. */
  readonly more: string | undefined;
  /** How many nodes are directly under it: what `read_surface(path, depth 1)` lists. */
  readonly width: number;
}

/**
 * The lines of a listing of more than one level, never a level in part (surface tree
 * ST3a, rulings 6 and 7).
 *
 * A **level** is what is printed directly under one node: its shown nodes and, in the
 * briefing, the line that counts the rest. Past {@link STRUCTURE_MAX_LINES} a listing used
 * to keep the lines of nodes holding the goal's observations and drop their siblings, out
 * of tree order; no cursor could resume that, and a cut in tree order drops every later
 * sibling too. So a level is now listed whole, or it is **one line under its parent** that
 * counts it and names the call that lists it — `read_surface(path, depth 1)`, which pages.
 * A collapsed level's parent keeps its line, and so do the parent's later siblings.
 *
 * Which levels get the room: the top nodes are always printed (every host — R1 at
 * {@link STRUCTURE_MAX_LINES} — or the node the listing starts from). Below them the
 * levels are taken in this order, each listed when it fits whole with one line for each
 * of its own nodes' levels: those that lead to an unfinished intent's node, then those
 * that lead to the goal's observations, then the others; nearer the top first, then in
 * tree order. A level that does not fit stays collapsed and the next is tried, so a wide
 * level does not take the room of a narrow one after it. An unfinished intent's node gets
 * no room of its own: its level is collapsed like any other.
 *
 * **A level of one node is never a collapsed line** (ST3a review 1, F6): the node's own
 * line costs the same one line and says more. When the level under that node has no line
 * to itself either, it is counted on the node's line, in the collapsed line's own words —
 * `… N nodes under <path>, …` and the call — so the pattern an agent was told is the one
 * it meets.
 *
 * When the top nodes with one line under each do not fit — more hosts than half the cap —
 * the top nodes are printed alone (`topOnly`), as the hosts were before this: R1's case.
 */
const fitLevels = (
  shown: readonly ShownNode[],
): {
  readonly lines: string[];
  /** How many levels are one line each. */
  readonly collapsed: number;
  readonly leftOut: number;
  /** The top nodes alone were printed, and not even a line under each fitted. */
  readonly topOnly: boolean;
} => {
  const levelOf = (index: number): number => {
    const each = shown[index];
    return each === undefined
      ? 0
      : each.under.length + (each.more === undefined ? 0 : 1);
  };
  const top = shown.flatMap((each, index) =>
    each.parent === -1 ? [index] : [],
  );
  let used = top.length + top.filter((index) => levelOf(index) > 0).length;
  if (used > STRUCTURE_MAX_LINES && top.length > 1) {
    return {
      lines: top.flatMap((index) => {
        const each = shown[index];
        return each === undefined ? [] : [structureLineOf(each.node)];
      }),
      collapsed: 0,
      leftOut: shown.length - top.length,
      // Only when something under them had a line to lose: a listing of the hosts alone
      // (`depth 0`) asked for nothing under them (ST3a review 1, F3).
      topOnly: top.some((index) => levelOf(index) > 0),
    };
  }
  /** 0 for a level that leads to an unfinished intent, 1 to an observation, 2 otherwise. */
  const rankOf = (each: ShownNode): number =>
    each.under.some((index) => (shown[index]?.node.intentsBelow ?? 0) > 0)
      ? 0
      : each.under.some(
            (index) => (shown[index]?.node.observationsBelow ?? 0) > 0,
          )
        ? 1
        : 2;
  const listed = new Set<number>();
  /** The one-node levels that did not fit: the node is printed in the line's place. */
  const alone = new Set<number>();
  const order = shown
    .flatMap((each, index) =>
      levelOf(index) > 0 ? [{ index, rank: rankOf(each), each }] : [],
    )
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.each.node.depth - b.each.node.depth ||
        a.index - b.index,
    );
  // A level's rank and depth are never before its parent's level's, so one pass in this
  // order has decided the level a node is in before it reaches the node's own.
  for (const { index, each } of order) {
    if (each.parent !== -1 && !listed.has(each.parent)) continue;
    const cost =
      levelOf(index) +
      each.under.filter((under) => levelOf(under) > 0).length -
      1;
    if (used + cost > STRUCTURE_MAX_LINES) {
      if (each.under.length === 1 && each.more === undefined) alone.add(index);
      continue;
    }
    listed.add(index);
    used += cost;
  }
  const lines: string[] = [];
  let collapsed = 0;
  let printed = 0;
  /**
   * A collapsed level in words: how wide it is, what is recorded in it — this goal's and
   * the goals' it reads, as every count of the structure (ST4b, RV2-N1) — and its call.
   */
  const levelWords = (each: ShownNode): string =>
    `… ${String(each.width)} node${each.width === 1 ? "" : "s"} under ${each.node.path}, ${each.node.observationsUnder === 0 ? "no observations" : observationsWord(each.node.observationsUnder)} below: read_surface(${each.node.path}, depth 1) lists ${each.width === 1 ? "it" : "them"}`;
  const print = (index: number): void => {
    const each = shown[index];
    if (each === undefined) return;
    lines.push(structureLineOf(each.node));
    printed += 1;
    if (levelOf(index) === 0) return;
    if (listed.has(index)) {
      for (const under of each.under) print(under);
      if (each.more !== undefined) lines.push(each.more);
      return;
    }
    const only = alone.has(index) ? each.under[0] : undefined;
    const node = only === undefined ? undefined : shown[only];
    if (only === undefined || node === undefined) {
      lines.push(`- ${levelWords(each)}`);
      collapsed += 1;
      return;
    }
    // The level's one node, in the line its level would have taken. It is here because
    // its own level did not fit beside it, so that one is counted on the same line.
    lines.push(
      levelOf(only) === 0
        ? structureLineOf(node.node)
        : `${structureLineOf(node.node)} · ${levelWords(node)}`,
    );
    printed += 1;
    if (levelOf(only) > 0) collapsed += 1;
  };
  for (const index of top) print(index);
  return { lines, collapsed, leftOut: shown.length - printed, topOnly: false };
};

/**
 * The API structure (surface tree ST2): the target's surface tree as one goal sees it, one
 * line per node, parents before their children — the node's path, how many of the goal's
 * observations are recorded on it and, where that differs, on it or anything below it, and
 * how many unfinished intents name it. No observation is printed: what is recorded on a
 * node is `read_node_observations(path)`. What "Coverage by asset" was before the tree.
 *
 * The briefing's section and `read_surface` print these same lines. Every line carries its
 * whole path, never an indented fragment: a path is what an agent copies into a read or an
 * intent's `nodes`, and it is matched exactly.
 *
 * ## Two forms
 *
 * `read_surface` prints a line for every node it was asked for. The briefing
 * (`briefing: true`) is pushed into every round of every goal of the target, so it prints
 * what this goal has to do with the tree and counts the rest (ST2 review 1, L1):
 *
 * - **Lines only for** the hosts, the nodes the goal has an observation or an unfinished
 *   intent on, and the nodes above those.
 * - **Every other node is counted**, in one line after what is printed under its parent:
 *   `… N more nodes under <parent>, no observations`. A whole target another
 *   goal mapped is then one line a host. `read_surface(path, depth 1)` lists them.
 * - **A node that only leads somewhere is left out**, as before: nothing recorded on it,
 *   no intent naming it, and exactly one node under it — `/api`, then `/api/orders`, on
 *   the way to `GET /api/orders/{id}`. Such a node is still a node and can be read and
 *   named; it would only repeat its child's count. A host is always printed.
 *
 * ## Both stop at {@link STRUCTURE_MAX_LINES} lines, a whole level at a time
 *
 * Unbounded, a target of some thousand nodes took the briefing past its ceiling and every
 * goal of that target lost its rounds, and one `read_surface` with no path put the whole
 * tree into a Pi session's context (243 KB at 3,603 nodes). Past the cap a level that does
 * not fit is one line ({@link fitLevels}); the briefing's section then ends with a line
 * that says so and points at `read_surface`, which is where a level is read in pages
 * ({@link structurePage}). The section itself is never paged.
 */
export const structureListing = (
  structure: readonly SurfaceStructureNode[],
  options: { readonly briefing?: boolean } = {},
): StructureListing => {
  if (structure.length === 0)
    return {
      lines: [
        `- none: nothing is recorded of this target's API yet. Nodes appear when an asset or an observation is recorded.`,
      ],
      leftOut: 0,
    };
  // Each node's parent, by index: the list is parents before their children. The node a
  // listing starts from has none, whatever its depth.
  const parentOf: number[] = [];
  const open: number[] = [];
  for (const [index, node] of structure.entries()) {
    while ((structure[open.at(-1) ?? -1]?.depth ?? -1) >= node.depth)
      open.pop();
    parentOf.push(open.at(-1) ?? -1);
    open.push(index);
  }
  // From the last node up, so a node's own totals are whole before its parent's take them:
  // how many nodes it is with those below it, and how many nodes are directly under it.
  const size = structure.map(() => 1);
  const children = structure.map(() => 0);
  for (let index = structure.length - 1; index >= 0; index -= 1) {
    const parent = parentOf[index] ?? -1;
    if (parent < 0) continue;
    size[parent] = (size[parent] ?? 0) + (size[index] ?? 0);
    children[parent] = (children[parent] ?? 0) + 1;
  }
  const briefing = options.briefing === true;
  // What the briefing prints of the tree: a host, or anything of the goal's own on the
  // node or below it — less a node that only leads to one. `read_surface` prints all.
  const kept = structure.map(
    (node) =>
      !briefing ||
      node.depth === 0 ||
      node.intentsBelow > 0 ||
      node.observationsBelow > 0,
  );
  const printed = structure.map(
    (node, index) =>
      kept[index] === true &&
      !(
        briefing &&
        node.depth > 0 &&
        node.observations === 0 &&
        node.intents === 0 &&
        children[index] === 1
      ),
  );
  // The rest, counted on the node above: a node that is not kept has nothing kept under
  // it, so its whole subtree goes into one number.
  const more = structure.map(() => 0);
  for (const [index] of structure.entries()) {
    const parent = parentOf[index] ?? -1;
    if (parent < 0 || kept[index] === true || kept[parent] !== true) continue;
    more[parent] = (more[parent] ?? 0) + (size[index] ?? 0);
  }
  const shown: ShownNode[] = [];
  /** Where each printed node is in `shown`. */
  const place = new Map<number, number>();
  for (const [index, node] of structure.entries()) {
    if (printed[index] !== true) continue;
    // The nearest printed node above: one that only leads here is passed over.
    let above = parentOf[index] ?? -1;
    while (above >= 0 && printed[above] !== true) above = parentOf[above] ?? -1;
    const parent = above < 0 ? -1 : (place.get(above) ?? -1);
    const count = more[index] ?? 0;
    place.set(index, shown.length);
    shown[parent]?.under.push(shown.length);
    shown.push({
      node,
      parent,
      under: [],
      more:
        count > 0
          ? `- … ${String(count)} more node${count === 1 ? "" : "s"} under ${node.path}, no observations`
          : undefined,
      width: children[index] ?? 0,
    });
  }
  const fitted = fitLevels(shown);
  const what = briefing ? "this section" : "a listing";
  const closing = fitted.topOnly
    ? [
        `- … nothing under these hosts is listed or counted: ${what} has room for ${String(STRUCTURE_MAX_LINES)} lines, and its hosts leave none for a line under each. read_surface(host, depth 1) lists the nodes directly under one host.`,
      ]
    : // `read_surface` needs none: every level it left out has its own line above.
      briefing && fitted.collapsed > 0
      ? [
          `- … this section stops at ${String(STRUCTURE_MAX_LINES)} lines: ${String(fitted.collapsed)} level${fitted.collapsed === 1 ? "" : "s"} that did not fit ${fitted.collapsed === 1 ? "is" : "are each"} one line above, with the read_surface call that lists it. A level is the nodes directly under one node; read_surface(path, depth 1) lists one whole, and its after continues a level longer than one answer.`,
        ]
      : [];
  return { lines: [...fitted.lines, ...closing], leftOut: fitted.leftOut };
};

/**
 * One level, a page at a time (surface tree ST3a): what `read_surface(path, depth 1)`
 * answers. `structure` is the node and the nodes directly under it, as the store hands
 * them over: in tree order, which among the nodes under one parent is by path.
 *
 * - **Plain tree order**, no node before another for what the goal has on it, so the last
 *   path of a page is exact as the next page's `after`.
 * - **`after` is compared as a string** in that same order, not looked up: a page starts
 *   at the first path that sorts after it. So a path an operator's merge has since taken
 *   away still continues the listing where it stood, and no revision of the tree is kept.
 *   An agent may miss a node recorded while it pages, until its next read.
 * - **A page carries only the nodes it lists.** The node's own line is on the first page
 *   and not repeated: the answer's `path` names it. Each line's counts are that node's own
 *   and its subtree's, so the pages add up to the node's totals.
 * - {@link STRUCTURE_MAX_LINES} lines a page: the first is the node and 149 under it.
 */
export const structurePage = (
  structure: readonly SurfaceStructureNode[],
  after?: string,
): StructurePage => {
  const [node, ...level] = structure;
  if (node === undefined)
    return {
      lines: [],
      leftOut: 0,
      levelTotal: 0,
      returned: 0,
      nextAfter: null,
    };
  const rest =
    after === undefined ? level : level.filter((each) => each.path > after);
  const page = rest.slice(
    0,
    STRUCTURE_MAX_LINES - (after === undefined ? 1 : 0),
  );
  const leftOut = rest.length - page.length;
  const last = page.at(-1);
  const lines = [
    ...(after === undefined ? [structureLineOf(node)] : []),
    ...page.map(structureLineOf),
  ];
  if (leftOut > 0)
    lines.push(
      `- … ${String(leftOut)} more node${leftOut === 1 ? "" : "s"} under ${node.path} after this page: call read_surface again with the same path and depth 1, and after set to the last path above (next_after)`,
    );
  else if (after !== undefined && page.length === 0)
    lines.push(
      level.length === 0
        ? `- … no node is under ${node.path}`
        : `- … none of the ${String(level.length)} node${level.length === 1 ? "" : "s"} under ${node.path} comes after that path: leave after out to list them from the first`,
    );
  return {
    lines,
    leftOut,
    levelTotal: level.length,
    returned: page.length,
    nextAfter: leftOut > 0 && last !== undefined ? last.path : null,
  };
};

/** {@link structureListing}'s lines alone: what the briefing prints. */
export const structureLines = (
  structure: readonly SurfaceStructureNode[],
  options: { readonly briefing?: boolean } = {},
): readonly string[] => structureListing(structure, options).lines;

/**
 * One observation's full record, as `read_observation` returns it: a heading with its
 * sequence and intent, then its body.
 */
export const observationRecord = (
  observation: Observation,
): readonly string[] => [
  `### ${observation.observationId} (sequence ${String(observation.sequence)}, under intent ${observation.provenance.intentId})`,
  ...observationBody(observation),
];

/** How many untested endpoints the briefing names; the rest are counted (goal port G1). */
export const UNTESTED_ENDPOINTS_SHOWN = 15;

/**
 * "Untested known endpoints" (goal port G1): the coverage gap as a hint, after the API
 * structure and only once the goal has an observation. Phrased as coverage
 * information, never as the next thing to do: a direction is chosen by claims and flows,
 * and an endpoint without a tested link may still have been exercised by an observation
 * that named it only in text.
 */
const renderUntestedEndpoints = (briefing: GoalBriefing): readonly string[] => {
  const gap = briefing.untestedEndpoints;
  if (gap === undefined) return [];
  const untested = gap.shown.length + gap.more;
  const lines: string[] = [
    ``,
    `## Untested known endpoints (${String(untested)} of ${String(gap.inScope)} in scope) — a hint`,
  ];
  if (untested === 0) {
    lines.push(
      ``,
      `None: every known in-scope endpoint has a tested link from this goal.`,
    );
    return lines;
  }
  lines.push(``);
  for (const entry of gap.shown)
    lines.push(`- ${entry.identity} [${entry.assetId}]`);
  if (gap.more > 0) lines.push(`- … and ${String(gap.more)} more`);
  return lines;
};

/**
 * The questions the goal's rounds asked the operator (goal-loop slice 4b, H5): answered ones
 * with the answer the operator confirmed, settled; open ones and the ones the operator
 * dismissed (round uata fix) marked so later rounds do not ask them again. Absent when no
 * question was ever asked.
 */
const renderOperatorQuestions = (briefing: GoalBriefing): readonly string[] => {
  const questions = briefing.operatorQuestions ?? [];
  if (questions.length === 0) return [];
  const lines: string[] = [
    ``,
    `## Questions to the operator (${String(questions.length)})`,
    ``,
    `An answered one is SETTLED: take its answer as given. An open one is waiting: do not ask it again. A dismissed one the operator found moot: do not ask it again, in any wording.`,
  ];
  questions.forEach((question, index) => {
    lines.push(
      ``,
      question.state === "answered"
        ? `${String(index + 1)}. Answered — ${question.question} → ${question.answer ?? ""} (confirmed by the operator${question.answeredAt === null ? "" : `, ${briefingTime(question.answeredAt)}`})`
        : question.state === "dismissed"
          ? `${String(index + 1)}. Dismissed by the operator, do not ask again — ${question.question}`
          : `${String(index + 1)}. Open, do not ask again — ${question.question}`,
    );
  });
  return lines;
};

/**
 * The notes waiting to be resolved (H5's "Notes from the operator"), printed through the
 * target's "Planner notes" brief. Absent when none waits.
 */
const renderOperatorNotes = (briefing: GoalBriefing): readonly string[] => {
  const section = briefing.notesSection ?? "";
  if (section === "") return [];
  return [
    ``,
    `## Notes from the operator (${String(briefing.operatorNotes?.length ?? 0)})`,
    ``,
    section,
  ];
};

const INTENT_STATUS_NOTES: Readonly<
  Record<GoalBriefingIntent["status"], string>
> = {
  proposed: "promoted and waiting for the operator's approval",
  open: "nothing is working it; the operator may run it",
  claimed: "its workers are running it now, one after another",
  completed_positive:
    "completed: at least one observation supports its thesis under the conditions tested",
  completed_inconclusive:
    "completed: its workers ran out without a positive or a clear negative",
  completed_negative:
    "completed: its thesis was not supported under the conditions tested (which is not 'safe')",
  closed_by_planner:
    "a planner round closed it, or withdrew it before it started; not a test result",
  rejected: "the operator decided it must not be tested; not a test result",
};

/**
 * The completed intents and their outcomes (goal-loop slice 5a, H4d): each derived from its
 * observations, and each speaking only to its thesis under the conditions tested — which the
 * protocol's rule 5 says and `read_observation` shows. Absent when none is completed.
 */
const renderCompleted = (briefing: GoalBriefing): readonly string[] => {
  const completed = briefing.intents.filter(
    (intent) => OUTCOME_LABEL[intent.status] !== undefined,
  );
  if (completed.length === 0) return [];
  const lines: string[] = [
    ``,
    `## Completed intents (${String(completed.length)})`,
  ];
  completed.forEach((intent, index) => {
    const under = briefing.index.filter(
      (entry) => entry.intentId === intent.intentId,
    );
    // No worker setup text here (thin briefing fix 1, M1): it is part of the full record
    // (D1), unbounded, and may break lines. The conditions are read_observation away.
    lines.push(
      ``,
      `${String(index + 1)}. Completed · ${withInconclusiveReason(OUTCOME_LABEL[intent.status] ?? intent.status, intent.inconclusiveReason)} — ${intent.question} (${intent.intentId})`,
      `   Observations: ${under.map((entry) => `${entry.observationId} (${outcomeOf(entry)})`).join(", ") || "none"}`,
      // How its workers ended their attempts (bug-forge C3): the verdict and its reason,
      // one line each. The reason is the worker's words, tag-neutralised and on one line.
      ...(intent.workerEnds ?? []).map(
        (end) =>
          `   ${end.attemptId} ${end.refused === undefined ? "ended by its worker" : `refused. ${end.refused} It ended`}: ${withInconclusiveReason(end.verdict ?? "no verdict", end.inconclusiveReason)}${end.constraintId === undefined ? "" : `, ${end.constraintId}`}${end.beforeResume === true ? ", before the goal was resumed" : ""} — ${oneLineClaim(end.reason, 300)}`,
      ),
    );
  });
  return lines;
};

/**
 * The goal's worker attempts running now (goal-loop slice 5a, decision 4): what the
 * butler may steer with `steer_attempt` or stop with `stop_attempt`, once per attempt per round
 * (surface tree ST3b-1: the butler's inbox and the goal agent's briefing carry this form).
 * Absent when none runs.
 */
const renderRunningNow = (briefing: GoalBriefing): readonly string[] => {
  const running = briefing.runningNow ?? [];
  if (running.length === 0) return [];
  const lines: string[] = [
    ``,
    `## Running now (${String(running.length)})`,
    ``,
    `read_attempt(attempt_id) reads one; steer_attempt(attempt_id, message) and stop_attempt(attempt_id, reason, message) at most once per attempt per round.`,
  ];
  running.forEach((attempt, index) => {
    const minutes = Math.max(
      0,
      Math.round((briefingNow() - attempt.startedAt) / 60_000),
    );
    lines.push(
      ``,
      `${String(index + 1)}. attempt_id: ${attempt.attemptId} · intent ${attempt.intentId}`,
      `   ${attempt.question}`,
      `   Worker: ${attempt.worker} · running ${String(minutes)} min · ${String(attempt.toolCalls)} tool call(s)`,
      `   Recorded so far: ${attempt.observations.length === 0 ? "nothing" : attempt.observations.map((observation) => `${observation.observationId} (${withInconclusiveReason(observation.outcome, observation.inconclusiveReason)}): ${observation.testedClaim}`).join("; ")}`,
      `   Last actions: ${attempt.lastActions.length === 0 ? "none seen yet" : ""}`,
      ...attempt.lastActions.map((action) => `     - ${action}`),
      `   Steers it already got: ${attempt.steers.length === 0 ? "none" : ""}`,
      ...attempt.steers.map(
        (steer) => `     - round ${steer.roundId}: ${steer.message}`,
      ),
    );
  });
  return lines;
};

/**
 * The target's approved constraints by node, in tree order (surface tree ST3b-2): what
 * every planner stage plans within. Absent when there is none — the planner's rule names
 * the section as one the briefing may have.
 */
const renderConstraints = (briefing: GoalBriefing): readonly string[] => {
  const approved = briefing.constraints?.approved ?? [];
  if (approved.length === 0) return [];
  return [
    ``,
    `## ${BRIEFING_CONSTRAINTS_HEADING} (${String(approved.length)})`,
    ``,
    `Approved rules about how this target may be tested, each on its node and everything under it. read_constraints(path) lists the ones on one node, above it and below it.`,
    ``,
    ...constraintLines(approved),
  ];
};

/**
 * The butler's part of the constraints (surface tree ST3b-2): the proposals of its goal's
 * workers to judge, every approved constraint, and what reaches each running attempt.
 */
const renderButlerConstraints = (briefing: GoalBriefing): readonly string[] => {
  const constraints = briefing.constraints;
  const pending = constraints?.pending ?? [];
  const approved = constraints?.approved ?? [];
  const lines: string[] = [
    ``,
    `## Constraint proposals (${String(pending.length)})`,
    ``,
  ];
  if (pending.length === 0) lines.push(`No proposal is waiting.`);
  else {
    lines.push(
      `judge_constraint(constraint_id, decision, remark) decides one: approve, to_operator or duplicate.`,
    );
    pending.forEach((each, index) => {
      lines.push(
        ``,
        `${String(index + 1)}. constraint_id: ${each.id} · ${each.kind} · on ${constraintNodeLabel(each.nodePath)}`,
        `   Rule: ${oneLineClaim(each.rule, 1000)}`,
        `   Why: ${each.why === null ? "not given" : oneLineClaim(each.why, 1000)}`,
        `   Evidence: ${each.evidence.length === 0 ? "none cited" : each.evidence.join(", ")}`,
        `   Proposed by: ${each.attemptId === null ? "a worker" : `attempt ${each.attemptId}`}${each.intentId === null ? "" : ` (intent ${each.intentId})`}`,
      );
    });
  }
  lines.push(``, `## Approved constraints (${String(approved.length)})`, ``);
  if (approved.length === 0) lines.push(`No constraint is approved.`);
  else lines.push(...constraintLines(approved));
  const given = constraints?.given ?? [];
  if (given.length > 0 && approved.length > 0) {
    lines.push(``, `## What each running worker was given`, ``);
    for (const each of given)
      lines.push(
        `- ${each.attemptId} (intent ${each.intentId}): ${each.constraintIds.length === 0 ? "none" : each.constraintIds.join(", ")}`,
      );
  }
  return lines;
};

/** How "Running now" is printed: every attempt's control detail, or one line an intent. */
export type RunningForm = "detail" | "lines";

/** Minutes since a moment, as "Running now" says them. */
const runningMinutes = (startedAt: number): number =>
  Math.max(0, Math.round((briefingNow() - startedAt) / 60_000));

/**
 * "Running now" for a round's creative stages (surface tree ST3b-1): **one line per running
 * intent** — its id, its attempt, how long it has run and its question — and none of the
 * control detail (tool calls, last actions, steers). That detail is what a stage steers and
 * stops by, and steering and stopping are the butler's: a challenger and the main agent
 * need to know only what is being worked, so they do not plan it twice. Absent when none
 * runs.
 */
const renderRunningLines = (briefing: GoalBriefing): readonly string[] => {
  const running = briefing.runningNow ?? [];
  if (running.length === 0) return [];
  // By intent, in the order its first running attempt is listed.
  const byIntent = new Map<string, RunningAttemptBrief[]>();
  for (const attempt of running) {
    const list = byIntent.get(attempt.intentId) ?? [];
    list.push(attempt);
    byIntent.set(attempt.intentId, list);
  }
  const lines: string[] = [
    ``,
    `## Running now (${String(byIntent.size)})`,
    ``,
    `Workers are testing these intents now, one line an intent: do not plan the same work again. read_attempt(attempt_id) reads one.`,
    ``,
  ];
  for (const [intentId, attempts] of byIntent) {
    const first = attempts[0];
    if (first === undefined) continue;
    const longest = Math.max(
      ...attempts.map((attempt) => runningMinutes(attempt.startedAt)),
    );
    lines.push(
      `- ${intentId} · ${attempts.map((attempt) => attempt.attemptId).join(", ")} · running ${String(longest)} min — ${oneLineClaim(first.question, 300)}`,
    );
  }
  return lines;
};

/**
 * The butler's inbox (surface tree ST3b-1): what a round's housekeeping stage is handed in
 * place of the goal's record — the goal, its workers running now with their control detail
 * ({@link renderRunningNow}, as the main agent was handed them before this role existed),
 * and the operator's notes not yet resolved.
 *
 * The notes are printed as their lines alone ({@link renderPlannerNotes}), not through the
 * target's "Planner notes" brief: that brief tells its reader to resolve every note, which
 * is the main agent's rule and the opposite of the butler's.
 *
 * Small by construction — no observation, no intent list, no tree — so it is not measured
 * against the briefing's ceiling: the record is one read away, and the butler has the reads.
 */
export const renderButlerInbox = (
  briefing: GoalBriefing,
  /** The pauses the operator ended, and the attempts a constraint ended. */
  changed: Pick<
    WhatChanged,
    "pauses" | "constraintStops" | "lastResumedAt"
  > = {},
): string => {
  const running = renderRunningNow(briefing);
  const notes = briefing.operatorNotes ?? [];
  return [
    `# Butler inbox`,
    ``,
    `This is one goal's housekeeping, not its record: the workers of the goal running`,
    `now, the operator's notes not yet resolved, the target's constraints, and the path`,
    `segments that may be ids. The record is one read away:`,
    `read_node_observations, read_ancestor_observations, read_observation and`,
    `read_surface. There is no prior conversation to consult.`,
    ``,
    `Target: ${briefing.targetId}`,
    `Goal: ${briefing.goalId}`,
    `Objective (the broad aim):`,
    `  ${briefing.title}`,
    ...(running.length === 0
      ? [``, `## Running now (0)`, ``, `No worker of this goal is running.`]
      : running),
    ...pausesAndStopsLines(changed, "## "),
    ``,
    `## Notes from the operator (${String(notes.length)})`,
    ``,
    notes.length === 0 ? `No note is waiting.` : renderPlannerNotes(notes),
    ...renderButlerConstraints(briefing),
    ...renderMergePlaces(briefing),
  ].join("\n");
};

/** How many places, and segments of one place, the butler's inbox lists. */
const MERGE_PLACES_MAX = 40;
const MERGE_SEGMENTS_MAX = 40;

/**
 * The butler's part of the tree (round graphids): one line a place, its literal segments and
 * the template already there. A place or a segment past the bound is counted, with the read
 * that lists it. A segment comes from a URL, so bit's tag is made inert in it.
 */
const renderMergePlaces = (briefing: GoalBriefing): readonly string[] => {
  const places = briefing.mergePlaces?.places ?? [];
  const lines = [``, `## Path segments (${String(places.length)})`, ``];
  if (places.length === 0)
    return [...lines, `No place of the tree has segments to compare.`];
  lines.push(
    `The places of the target's tree with several segments, the fullest first. merge_path_segments(paths) makes the ones that are ids of one kind one {id}. A path is the place, a slash and the segment.`,
    ``,
  );
  for (const place of places.slice(0, MERGE_PLACES_MAX)) {
    const shown = place.segments.slice(0, MERGE_SEGMENTS_MAX);
    const more = place.segments.length - shown.length;
    lines.push(
      `- ${neutraliseTag(place.parent)}/ : ${neutraliseTag(shown.join(" · "))}${more === 0 ? "" : ` · … ${String(more)} more: read_surface(path: ${JSON.stringify(neutraliseTag(place.parent))}, depth: 1) lists them`}${place.templates.length === 0 ? "" : ` · already a template: ${place.templates.join(", ")}`}`,
    );
  }
  if (places.length > MERGE_PLACES_MAX)
    lines.push(
      `- … ${String(places.length - MERGE_PLACES_MAX)} more places with fewer segments: read_surface lists the tree`,
    );
  return lines;
};

/**
 * Whether a round's butler has anything to do: a worker running, a note waiting, a
 * constraint one of the goal's workers proposed and nobody has judged (surface tree ST3b-2),
 * or a path segment made since a butler of this target last looked (round graphids).
 */
export const butlerHasWork = (briefing: GoalBriefing): boolean =>
  (briefing.runningNow?.length ?? 0) > 0 ||
  (briefing.operatorNotes?.length ?? 0) > 0 ||
  (briefing.constraints?.pending.length ?? 0) > 0 ||
  briefing.mergePlaces?.unseen === true;

/** The clock "Running now" measures against; a seam for the tests. */
let briefingNow = (): number => Date.now();
export const setBriefingClock = (now: () => number): void => {
  briefingNow = now;
};

/**
 * The drafts a planner round closed instead of promoting (H5's "Closed by planner"): the
 * attempts they cite and the conditions those tested under; and the waiting intents one
 * withdrew (round intentorder). Absent when there are none.
 */
const renderClosed = (
  intents: readonly GoalBriefingIntent[],
): readonly string[] => {
  const closed = intents.filter(
    (intent) =>
      intent.status === "closed_by_planner" && intent.closure !== undefined,
  );
  if (closed.length === 0) return [];
  const lines: string[] = [
    ``,
    `## Closed by planner (${String(closed.length)})`,
  ];
  closed.forEach((intent, index) => {
    const closure = intent.closure;
    if (closure === undefined) return;
    lines.push(
      ``,
      `${String(index + 1)}. ${intent.question} (${intent.intentId})`,
      // Both are the main agent's own text: cut to one line each, so neither can open a
      // heading of its own in the briefing (slice A review 2, M1/L3).
      `   ${closedWords(closure)}`,
      // The reason keeps its own, longer cap: it ends with what the closure does not
      // cover, which a claim-length cut would drop (thin briefing D review M1).
      `   Reason: ${oneLineClaim(closure.reason, CLOSURE_REASON_LINE_MAX)}`,
    );
  });
  return lines;
};

/**
 * Renders the goal's intents, each with the state of its own work.
 *
 * In the volatile tail rather than above the observations, because a status moves — see
 * this module's header for what that would cost.
 *
 * The statuses are spelled out rather than listed as bare words. An intent that is
 * `answered` is not a question that is settled: it means one attempt succeeded and
 * recorded something, and whether that something answers the question is a judgement
 * nothing here makes. The same distinction `addressedWithEvidence` carries in the open
 * questions below.
 */
/** What a planner is told of an intent whose workers' refusals left it unanswered. */
const refusedIntentLines = (
  intent: Pick<GoalBriefingIntent, "refusedWorkers">,
): readonly string[] =>
  intent.refusedWorkers === undefined
    ? []
    : [
        `  no answer: the models of its workers refused part of the test. Its question is not answered, whatever they recorded. It waits for a decision and no worker starts on it by itself; you may ask the same question again, for a worker on a model of another family.`,
        ...intent.refusedWorkers.map((line) => `  - ${line}`),
      ];

const renderIntents = (
  intents: readonly GoalBriefingIntent[],
  /** The order the waiting ones start in, of every kind. */
  runOrder: GoalBriefing["runOrder"],
  /** Every intent of the goal, of any kind: "none created yet" is said only of none. */
  all = intents.length,
): readonly string[] => {
  if (intents.length === 0) {
    return all === 0
      ? [`## Intents already under this goal`, ``, `- none created yet`]
      : [
          `## Intents already under this goal`,
          ...runOrderLines(runOrder),
          ``,
          `- no exploration intent yet; the ones below are of other kinds`,
        ];
  }
  // A completed or closed one is listed once, in its own section below (ST4b, ST3c review 2
  // RV2-N2): listed here too, it took room the fit could give to the observations.
  const elsewhere = (intent: GoalBriefingIntent): boolean =>
    OUTCOME_LABEL[intent.status] !== undefined ||
    (intent.status === "closed_by_planner" && intent.closure !== undefined);
  const here = intents.filter((intent) => !elsewhere(intent));
  const lines: string[] = [
    `## Intents already under this goal (${String(intents.length)})`,
  ];
  const away = intents.length - here.length;
  if (away > 0)
    lines.push(
      ``,
      here.length === 0
        ? `${away === 1 ? "It is" : `All ${String(away)} are`} listed under Completed intents or Closed by planner below.`
        : `${String(away)} of them ${away === 1 ? "is" : "are"} listed under Completed intents or Closed by planner below; the other ${here.length === 1 ? "one is" : `${String(here.length)} are`} here.`,
    );
  lines.push(...runOrderLines(runOrder));
  for (const intent of here) {
    lines.push(
      ``,
      // A completed-inconclusive intent with its worker's reason (findings loop F1).
      `- [${withPlace(withInconclusiveReason(intent.status, intent.inconclusiveReason), runOrder, intent.intentId)}] ${intent.intentId} — ${INTENT_STATUS_NOTES[intent.status]}`,
      `  ${intent.question}`,
      // Only what is there (thin briefing 2): a top-level direction says nothing here.
      ...(intent.anchoredTo.length === 0
        ? []
        : [`  anchored to: ${intent.anchoredTo.join(", ")}`]),
      // The surface nodes it names (surface tree ST2); `; ` between, as a path has spaces.
      ...(intent.nodes === undefined || intent.nodes.length === 0
        ? []
        : [`  nodes: ${intent.nodes.join("; ")}`]),
      ...(intent.addressesDimension === null
        ? []
        : [`  addresses: ${intent.addressesDimension}`]),
      ...(intent.rejectionReason === undefined
        ? []
        : [
            `  rejected by ${intent.rejectedBy ?? "the operator"}: ${intent.rejectionReason}`,
          ]),
      // Held open by a positive nobody has checked (findings loop F4): neither answered
      // nor failed, and nothing a round does moves it.
      ...(intent.triagePending === undefined
        ? []
        : [
            `  held open: ${intent.triagePending.join(", ")} ${intent.triagePending.length === 1 ? "is a positive" : "are positives"} the triager has not checked (triage pending). It reaches no outcome until the operator settles that; do not plan a retest of it meanwhile.`,
          ]),
      // No worker answered it, for a refusal (round workerfb1): the question is still open.
      ...refusedIntentLines(intent),
    );
  }
  return lines;
};
