/**
 * The goal briefing: one planner round's whole input, arranged by what to plan from (goal
 * port G2, the operator's decisions of 2026-11-21).
 *
 * `briefing.ts` builds the **intent**-scoped briefing a worker session gets, and its
 * header is the reasoning this file inherits: everything is read from the store at a
 * recorded sequence and nothing from a previous transcript; the two record formats are
 * rendered differently rather than smoothed together, because manufacturing actors and
 * per-action counts out of summary prose would be fabrication. An observation's body is
 * rendered here by that file's own {@link observationBody}, so the two briefings show one
 * observation one way.
 *
 * **Every observation is named; bodies are selected; the rest is one call away.** Until G2
 * this briefing printed every observation in full, ascending, and grew linearly until a
 * long hunt reached the ceiling and planning stopped. Now:
 *
 * 1. the goal, why this round started and what changed (the caller's `opening`);
 * 2. the work: open questions — dimensions, attached to the observation that raised them
 *    and never hung on endpoints (the operator: anchoring them to endpoints biases a planner
 *    towards single-endpoint bugs and away from multi-endpoint flows) — then the intents,
 *    what runs now and the operator's questions and notes;
 * 3. the **coverage index**: host → endpoint, one line per observation repeated under every
 *    asset it links (a multi-asset line names its flow), labelled a reference and not a
 *    to-do, then the "untested known endpoints" hint;
 * 4. **Records**: the full bodies this round needs, once each, keyed by id — observations
 *    since the previous round began (G2 fix 2), the latest per asset, claim and actors (not
 *    superseded), the ones open work builds on, and the ones that link no asset — except
 *    that a settled intent's non-positive observations from before the previous round began
 *    are condensed unless open work builds on them (`coverage.ts` decides which, and sets out
 *    the precedence and when an open question counts as open work).
 *
 * Every other observation is **condensed** to its line, and `read_observation` returns it
 * in full; `condensedObservationIds` lists them. Nothing is omitted: an observation is
 * either in Records or named by its line. Above the configured ceiling the build still
 * **refuses** rather than shortening.
 *
 * **What G2 gave up: the stable prefix.** The old order put every observation first and
 * every moving part after {@link PREPARATION_HEADING}, so a briefing extended the previous
 * one byte for byte. The operator's order puts what moves — the opening, the questions, the
 * intents — first, for emphasis, and which bodies are printed changes from round to round,
 * so no prefix of this text is stable any more. A reader diffing two briefings now diffs
 * sections, and a provider's prefix cache reuses only the framing before the briefing.
 */
import {
  type BriefedObservation,
  type BriefingRecordReason,
  type CoverageLine,
  type GoalBriefing,
  type GoalBriefingIntent,
  type Observation,
  type RunningAttemptBrief,
} from "@bit/contracts";
import { literalDefault } from "@bit/env";
import { Effect, Option, Schema } from "effect";

import {
  PREPARATION_HEADING,
  observationBody,
  openQuestionsOf,
  renderOpenQuestions,
} from "./briefing";
import { ObservationStore, type StoredIntent } from "../persistence/store";
import { WorkerActivity } from "../run/workerActivity";
import { attemptPill, pillText } from "../run/workerChain";
import { briefingTime, plannerNotesSection } from "@bit/prompts";
import { briefText } from "../agent/promptTexts";
import { actorsText, briefedObservations, coverageIndex } from "./coverage";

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
}

const briefingIntent = (
  intent: StoredIntent,
  roundNumbers: ReadonlyMap<string, number>,
): GoalBriefingIntent => ({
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
        },
      }
    : {}),
  ...(intent.status === "rejected" && intent.rejection !== null
    ? { rejectionReason: intent.rejection.reason }
    : {}),
});

/**
 * Builds the briefing for one goal, or refuses.
 *
 * `maxChars` is the ceiling, defaulting to {@link DEFAULT_GOAL_BRIEFING_MAX_CHARS};
 * `main.ts` passes what `GOAL_BRIEFING_MAX_CHARS` says. The order of operations is the
 * ruling: assemble everything, render it, measure the text, and only then decide whether
 * to hand it over. There is no path on which a brief over the ceiling is shortened and
 * returned, and no path on which one under it is missing an observation.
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
  const operatorNotes = yield* store.waitingNotes(goalId);
  const notesSection =
    operatorNotes.length === 0
      ? ""
      : plannerNotesSection(
          yield* briefText(store, goal.targetId, "planner-notes"),
          operatorNotes,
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
          testedClaim: observation.testedClaim,
        })),
      lastActions: entry.lastActions,
      steers: steers
        .filter((steer) => steer.attemptId === entry.attemptId)
        .map((steer) => ({ roundId: steer.roundId, message: steer.message })),
    });
  }

  // The in-scope endpoints no observation of this goal linked as tested (goal port G1).
  // Only once the goal has an observation (goal port G2): on an empty goal the list was
  // all the briefing had, and a planner built its first intent from it (G1 review).
  const estate =
    observations.length === 0
      ? []
      : yield* store.assetsWithScope(goal.targetId);
  const tested = yield* store.testedAssetsForGoal(goalId);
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

  // Which bodies are printed in full (goal port G2): `coverage.ts` decides from the goal's
  // observations, its live intents and open questions, and what landed since the previous
  // round — the "what changed" block's own read.
  const briefedIntents = intents.map((intent) =>
    briefingIntent(intent, roundNumbers),
  );
  const changed = yield* store.whatChangedSince(goalId);
  const index = briefedObservations({
    observations,
    intents: briefedIntents,
    openQuestions: openQuestionsOf(observations, dimensions, links, schedules),
    sinceLastRound: new Set(
      changed.observations.map((observation) => observation.observationId),
    ),
  });
  const inRecords = new Set(
    index
      .filter((entry) => entry.recordBecause.length > 0)
      .map((entry) => entry.observationId),
  );

  const draft: GoalBriefing = {
    targetId: goal.targetId,
    goalId: goal.goalId,
    title: goal.title,
    preparedAtSequence: sequence,
    intents: briefedIntents,
    observations,
    index,
    coverage: coverageIndex(observations),
    condensedObservationIds: index
      .filter((entry) => !inRecords.has(entry.observationId))
      .map((entry) => entry.observationId),
    ...(options.opening === undefined || options.opening === ""
      ? {}
      : { opening: options.opening }),
    // `includedInBriefing` is "its full record is under Records".
    openQuestions: openQuestionsOf(
      observations,
      dimensions,
      links,
      schedules,
      inRecords,
    ),
    // Replaced below with the measured length. `renderGoalBriefing` does not read it —
    // see its note — so rendering the draft gives the same text as rendering the result.
    sizeChars: 0,
    operatorQuestions,
    operatorNotes,
    notesSection,
    ...(runningNow.length === 0 ? {} : { runningNow }),
    ...(untestedEndpoints === undefined ? {} : { untestedEndpoints }),
  };

  const rendered = renderGoalBriefing(draft);
  const sizeChars = rendered.length;
  // The challengers' text is the same briefing under another opening; a round sends both,
  // so both are measured (the G2 review: it was rendered after the check, unmeasured).
  const challengerRendered =
    options.challengerOpening === undefined
      ? undefined
      : renderGoalBriefing({ ...draft, opening: options.challengerOpening });
  const largest = Math.max(sizeChars, challengerRendered?.length ?? 0);
  if (largest > maxChars) {
    return yield* new GoalBriefingTooLarge({
      goalId,
      sizeChars: largest,
      maxChars,
    });
  }
  return {
    briefing: { ...draft, sizeChars },
    rendered,
    ...(challengerRendered === undefined ? {} : { challengerRendered }),
  } satisfies PreparedGoalBriefing;
});

/**
 * Renders a goal briefing as the text a planner round receives, in the operator's order
 * (goal port G2): the goal, why and what changed; the work; the coverage index; Records;
 * then the preparation status.
 *
 * **`sizeChars` is not read.** A number describing the length of the text it sits inside
 * would be its own fixed point. The size travels beside the text — on the briefing and in
 * the panel — so `renderGoalBriefing(draft).length` is the size of the finished briefing.
 *
 * Counts are not summarised into a verdict, for `renderBriefing`'s reason: one negative
 * observation must not read as "this goal is settled" (DECISIONS.md §4).
 */
export const renderGoalBriefing = (briefing: GoalBriefing): string => {
  const lines: string[] = [
    `# Planner briefing`,
    ``,
    `This is one goal's record, arranged by what to plan from. Every observation recorded`,
    `under the goal is named in it; the full record of the ones this round needs is under`,
    `Records, and read_observation(observation_id) returns any other in full. There is no`,
    `prior conversation to consult.`,
    ``,
    `Target: ${briefing.targetId}`,
    `Goal: ${briefing.goalId}`,
    `Objective (the broad aim, NOT settled by any single observation below):`,
    `  ${briefing.title}`,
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
  lines.push(
    ``,
    ...renderOpenQuestions(briefing.openQuestions, {
      foldAddressedWithEvidence: true,
      condensed: true,
    }),
  );
  lines.push(``, ...renderIntents(briefing.intents));
  lines.push(...renderCompleted(briefing));
  lines.push(...renderClosed(briefing.intents));
  lines.push(...renderRunningNow(briefing));
  lines.push(...renderOperatorQuestions(briefing));
  lines.push(...renderOperatorNotes(briefing));

  // 3. The coverage index, a reference; then the hint.
  lines.push(...renderCoverage(briefing));
  lines.push(...renderUntestedEndpoints(briefing));

  // 4. Records.
  lines.push(...renderRecords(briefing));

  const condensed = briefing.condensedObservationIds.length;
  lines.push(
    ``,
    PREPARATION_HEADING,
    `Prepared from control-plane state at graph sequence ${String(briefing.preparedAtSequence)}.`,
    `This is a provenance marker, not a snapshot: the graph can be read again and may`,
    `have moved on.`,
    ``,
    `Observations named: ${String(briefing.index.length)}. In full under Records: ${String(
      briefing.index.length - condensed,
    )}. Condensed to their line: ${String(condensed)}.`,
    `Nothing is omitted: every observation of the goal is named above, and`,
    `read_observation(observation_id) returns a condensed one in full.`,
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

/** Why a body is in Records, in the heading's words. */
const RECORD_REASON_WORDS: Readonly<Record<BriefingRecordReason, string>> = {
  since_last_round: "recorded since the previous round began",
  latest: "the latest on its assets for its claim and actors",
  open_work: "open work builds on it",
  unlinked: "it links no asset",
};

/**
 * Where an observation's record is: below, or condensed — saying so when it is condensed
 * because its intent is settled rather than because a later one supersedes it.
 */
const recordMark = (entry: BriefedObservation): string =>
  entry.recordBecause.length > 0
    ? "in Records"
    : entry.intentSettled && entry.supersededBy === null
      ? `condensed: intent ${entry.intentId} is settled`
      : "condensed";

/**
 * One observation's line, as the coverage index repeats it under each asset: id, outcome,
 * how it links this asset, the actor roles it ran under, its claim on one line, its flow
 * when it names several assets, what supersedes it, and whether its record is below or one
 * read_observation away.
 */
const indexLine = (entry: BriefedObservation, line: CoverageLine): string => {
  const parts = [
    entry.observationId,
    entry.outcome,
    line.relations.join(" + "),
    actorsText(entry.actors),
    entry.claim,
  ];
  if (entry.flow.length > 1) parts.push(`[flow: ${entry.flow.join(" → ")}]`);
  if (entry.supersededBy !== null)
    parts.push(`superseded by ${entry.supersededBy}`);
  parts.push(recordMark(entry));
  return `- ${line.members.length > 0 ? `(${line.members.join(", ")}) ` : ""}${parts.join(" · ")}`;
};

/**
 * The coverage index (goal port G2): host → endpoint, each with the lines of the
 * observations that linked it, labelled as a reference of what has been touched — never a
 * list of what to do next. Then the observations that link nothing, named.
 */
const renderCoverage = (briefing: GoalBriefing): readonly string[] => {
  const lines: string[] = [
    ``,
    `## Coverage index — a reference, not a to-do`,
    ``,
    `What this goal's observations have touched, host by host and endpoint by endpoint: a`,
    `place to look up what was already tested where and how it came out. It is not a list of`,
    `what to do next — plan from the claims, flows and open questions above. Each`,
    `observation is one line, repeated under every asset it links; a line naming several`,
    `assets gives its flow in the order the worker sent them, and every line names the`,
    `actors it ran under ("as bob", "anonymous"). Endpoints whose paths differ only in ids`,
    `share one {id} line. "in Records" means the full record is below; "condensed" means`,
    `read_observation(observation_id) returns it — a later observation of the same claim,`,
    `assets and actors superseded it, or its intent is settled and it was recorded before`,
    `the previous round began and is not positive.`,
  ];
  const byId = new Map(
    briefing.index.map((entry) => [entry.observationId, entry] as const),
  );
  const line = (each: CoverageLine): string[] => {
    const entry = byId.get(each.observationId);
    return entry === undefined ? [] : [indexLine(entry, each)];
  };
  if (briefing.coverage.length === 0) {
    lines.push(``, `- no observation of this goal links an asset yet`);
  }
  for (const host of briefing.coverage) {
    lines.push(
      ``,
      `### ${host.host}${host.hostAssetId === null ? "" : ` [${host.hostAssetId}]`}`,
    );
    for (const each of host.lines) lines.push(...line(each));
    for (const endpoint of host.endpoints) {
      lines.push(
        endpoint.members.length > 1
          ? `#### ${endpoint.label} — ${String(endpoint.members.length)} endpoints: ${endpoint.members
              .map((member) => `${member.path} [${member.assetId}]`)
              .join(", ")}`
          : `#### ${endpoint.label} [${endpoint.members[0]?.assetId ?? ""}]`,
      );
      for (const each of endpoint.lines) lines.push(...line(each));
    }
  }
  const unlinked = briefing.index.filter((entry) => entry.flow.length === 0);
  if (unlinked.length > 0) {
    lines.push(
      ``,
      `### Observations that link no asset (${String(unlinked.length)})`,
      `Each is in full under Records unless its intent is settled and it was recorded before`,
      `the previous round began and is not positive.`,
      ...unlinked.map(
        (entry) =>
          `- ${entry.observationId} · ${entry.outcome} · ${actorsText(entry.actors)} · ${entry.claim} · ${recordMark(entry)}`,
      ),
    );
  }
  return lines;
};

/**
 * Records (goal port G2): the full bodies this round needs, once each, ascending by
 * sequence, each heading saying why it is here. The rest are named in the index and
 * condensed.
 */
const renderRecords = (briefing: GoalBriefing): readonly string[] => {
  const because = new Map(
    briefing.index.map(
      (entry) => [entry.observationId, entry.recordBecause] as const,
    ),
  );
  const printed = briefing.observations.filter(
    (observation) => (because.get(observation.observationId) ?? []).length > 0,
  );
  const lines: string[] = [
    ``,
    `## Records (${String(printed.length)} of ${String(briefing.observations.length)} observations in full)`,
    ``,
    `The full record of each observation this round needs, keyed by id. Every other one is`,
    `named by its line in the coverage index; read_observation(observation_id) returns it.`,
  ];
  if (printed.length === 0) lines.push(``, `- none`);
  for (const observation of printed) {
    lines.push(
      ``,
      ...observationRecord(observation, because.get(observation.observationId)),
    );
  }
  return lines;
};

/**
 * One observation's full record, as Records prints it and `read_observation` returns it: a
 * heading with its sequence and intent — and, in Records, why it is there — then its body.
 */
export const observationRecord = (
  observation: Observation,
  because?: readonly BriefingRecordReason[],
): readonly string[] => [
  `### ${observation.observationId} (sequence ${String(observation.sequence)}, under intent ${observation.provenance.intentId})${
    because === undefined || because.length === 0
      ? ""
      : ` — in full: ${because.map((reason) => RECORD_REASON_WORDS[reason]).join("; ")}`
  }`,
  ...observationBody(observation),
];

/** How many untested endpoints the briefing names; the rest are counted (goal port G1). */
export const UNTESTED_ENDPOINTS_SHOWN = 15;

/**
 * "Untested known endpoints" (goal port G1): the coverage gap as a hint, after the coverage
 * index (goal port G2) and only once the goal has an observation. Phrased as coverage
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
    ``,
    `Coverage information, not a to-do: in-scope endpoints this target knows that no`,
    `observation of this goal linked as tested. Choose directions by the claims and flows`,
    `worth testing; an endpoint here may still have been exercised by an observation that`,
    `named it only in its text.`,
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
 * with the answer the operator confirmed, settled; open ones marked so later rounds do not
 * ask them again. Absent when no question was ever asked.
 */
const renderOperatorQuestions = (briefing: GoalBriefing): readonly string[] => {
  const questions = briefing.operatorQuestions ?? [];
  if (questions.length === 0) return [];
  const lines: string[] = [
    ``,
    `## Questions to the operator (${String(questions.length)})`,
    ``,
    `Questions planner rounds asked the operator. An answered one is SETTLED: take its answer`,
    `as given. An open one is waiting for them: do not ask it again. None holds anything back.`,
  ];
  questions.forEach((question, index) => {
    lines.push(
      ``,
      question.state === "answered"
        ? `${String(index + 1)}. Answered — ${question.question} → ${question.answer ?? ""} (confirmed by the operator${question.answeredAt === null ? "" : `, ${briefingTime(question.answeredAt)}`})`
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
    "a planner round closed it citing attempts already in the graph; not a test result",
  rejected: "the operator decided it must not be tested; not a test result",
};

const OUTCOME_LABEL: Readonly<Record<string, string>> = {
  completed_positive: "Positive",
  completed_inconclusive: "Inconclusive",
  completed_negative: "Negative",
};

/**
 * The completed intents and their outcomes (goal-loop slice 5a, H4d): each derived from its
 * observations, and each speaking only to its thesis under the conditions tested. Absent when
 * none is completed.
 */
const renderCompleted = (briefing: GoalBriefing): readonly string[] => {
  const completed = briefing.intents.filter(
    (intent) => OUTCOME_LABEL[intent.status] !== undefined,
  );
  if (completed.length === 0) return [];
  const lines: string[] = [
    ``,
    `## Completed intents (${String(completed.length)})`,
    ``,
    `Each outcome is derived from the intent's own observations and speaks to its thesis`,
    `under the conditions tested, never more. Negative is not 'safe' or 'not vulnerable':`,
    `it means the thesis was not supported under those conditions.`,
  ];
  completed.forEach((intent, index) => {
    const under = briefing.observations.filter(
      (observation) => observation.provenance.intentId === intent.intentId,
    );
    const conditions = [
      ...new Set(
        under.map((observation) =>
          observation._tag === "caseBased"
            ? observation.setup
            : `${observation.conditions.endpoint} · ${observation.conditions.account}`,
        ),
      ),
    ];
    lines.push(
      ``,
      `${String(index + 1)}. Completed · ${OUTCOME_LABEL[intent.status] ?? intent.status} — ${intent.question} (${intent.intentId})`,
      `   Conditions tested: ${conditions.length === 0 ? "none recorded" : conditions.join("; ")}`,
      `   Observations: ${under.map((observation) => `${observation.observationId} (${observation.outcome})`).join(", ") || "none"}`,
    );
  });
  return lines;
};

/**
 * The goal's worker attempts running now (goal-loop slice 5a, decision 4): what the main
 * agent may steer with `steer_attempt` or stop with `stop_attempt`, once per attempt per round.
 * Absent when none runs.
 */
const renderRunningNow = (briefing: GoalBriefing): readonly string[] => {
  const running = briefing.runningNow ?? [];
  if (running.length === 0) return [];
  const lines: string[] = [
    ``,
    `## Running now (${String(running.length)})`,
    ``,
    `Worker attempts of this goal running while you plan. You may steer one with`,
    `steer_attempt(attempt_id, message), or stop a stray one with`,
    `stop_attempt(attempt_id, reason, message) — each once per attempt in this round, and`,
    `sparingly. read_attempt reads one in detail.`,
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
      `   Recorded so far: ${attempt.observations.length === 0 ? "nothing" : attempt.observations.map((observation) => `${observation.observationId} (${observation.outcome}): ${observation.testedClaim}`).join("; ")}`,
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

/** The clock "Running now" measures against; a seam for the tests. */
let briefingNow = (): number => Date.now();
export const setBriefingClock = (now: () => number): void => {
  briefingNow = now;
};

/**
 * The drafts a planner round closed instead of promoting (H5's "Closed by planner"): the
 * attempts they cite and the conditions those tested under. Absent when there are none.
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
    ``,
    `Drafts a planner round closed because attempts already in the graph answer them. They`,
    `are not test results; do not draft them again unless the cited attempts do not hold.`,
  ];
  closed.forEach((intent, index) => {
    const closure = intent.closure;
    if (closure === undefined) return;
    lines.push(
      ``,
      `${String(index + 1)}. ${intent.question} (${intent.intentId})`,
      `   Closed${closure.roundNumber === null ? "" : ` in round ${String(closure.roundNumber)}`}, citing attempts ${closure.attemptIds.join(", ")}: ${closure.conditions}`,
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
const renderIntents = (
  intents: readonly GoalBriefingIntent[],
): readonly string[] => {
  if (intents.length === 0) {
    return [`## Intents already under this goal`, ``, `- none created yet`];
  }
  const lines: string[] = [
    `## Intents already under this goal (${String(intents.length)})`,
    ``,
    `Every direction that has already been created here, oldest first, including the ones`,
    `that are completed or were rejected. A completed outcome speaks to the intent's thesis`,
    `under the conditions tested and nothing wider; a rejected or planner-closed intent is`,
    `not a test result at all.`,
  ];
  for (const intent of intents) {
    lines.push(
      ``,
      `- [${intent.status}] ${intent.intentId} — ${INTENT_STATUS_NOTES[intent.status]}`,
      `  ${intent.question}`,
      `  anchored to: ${intent.anchoredTo.length === 0 ? "nothing (a top-level direction)" : intent.anchoredTo.join(", ")}`,
      `  addresses: ${intent.addressesDimension ?? "no recorded dimension"}`,
      ...(intent.rejectionReason === undefined
        ? []
        : [`  rejected by the operator: ${intent.rejectionReason}`]),
    );
  }
  return lines;
};
