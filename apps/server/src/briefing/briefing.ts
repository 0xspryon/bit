/**
 * Deterministic briefing rendering (DECISIONS.md §17 "deterministic briefing selection").
 *
 * Everything here is read from the store at a recorded sequence. No part of a previous
 * session's transcript, and no model-generated digest, is involved — the point of the
 * fresh-session proof is that knowledge survives in the graph, not in a conversation.
 *
 * Omissions are disclosed by ID so a reader can distinguish "the graph does not know
 * this" from "this briefing did not include it".
 *
 * **A later briefing extends an earlier one.** Observations are selected newest-first
 * and rendered oldest-first, and every line that depends on how much has been recorded
 * — the graph sequence, the counts, the omission list, the open questions and their
 * statuses — sits below {@link PREPARATION_HEADING}. So the text above that heading
 * grows by whole observation blocks and never changes the ones already there: brief
 * `n + 1` starts with brief `n`'s stable part byte for byte ({@link stablePrefixOf}).
 *
 * That is a property worth having for two independent reasons. A reader diffing two
 * briefings sees only what was added, and a harness whose provider does prefix caching
 * can reuse everything it has already sent.
 *
 * Two honest limits. The property holds only while the truncation window has room: once
 * more than `limit` observations exist, the oldest included one drops out and the stable
 * part is rewritten from its first block. And it says nothing about the tail, which is
 * *supposed* to change — a question moving from `uninvestigated` to addressed is exactly
 * what a planner is reading for.
 *
 * Two record formats are rendered, and the difference is shown rather than smoothed
 * over. A case-based observation renders its cases, each with its actors, ownership facts
 * and ordered actions. A summary-format observation renders its flattened conditions and
 * prose under an explicit format heading, because manufacturing actors and per-action
 * counts out of that prose would be fabrication (DECISIONS.md §21). A reader is told
 * which they are looking at.
 */
import {
  type Briefing,
  type CaseBasedObservation,
  type DimensionSchedule,
  type FollowUpStatus,
  type Observation,
  type ObservationReference,
  type ObservationTestCase,
  type OpenQuestion,
  type SummaryObservation,
} from "@bit/contracts";
import {
  WORKER_REFUSED_MARK,
  withInconclusiveReason,
  type InconclusiveReason,
} from "@bit/contracts";
import { Effect, Schema } from "effect";

import {
  ObservationStore,
  type DimensionLink,
  type DimensionScheduleRow,
  type StoredDimension,
} from "../persistence/store";

/**
 * The heading that separates the stable part of a rendered briefing from the rest.
 *
 * Named and exported because the separation is a property to be tested, not a layout
 * preference: a count or a sequence number moved above this line silently destroys it.
 */
export const PREPARATION_HEADING = "## Preparation status";

/**
 * The part of a rendered briefing determined only by the intent and the observations
 * already recorded under it.
 *
 * The whole string when the heading is absent, which cannot happen for output of
 * {@link renderBriefing} but keeps this total for any other caller.
 */
export const stablePrefixOf = (rendered: string): string => {
  const index = rendered.indexOf(PREPARATION_HEADING);
  return index === -1 ? rendered : rendered.slice(0, index);
};

/**
 * A briefing that cannot be built.
 *
 * Tagged, and distinct from the store's own failures: "this intent does not exist" is
 * a different thing for a caller to handle than "SQLite is unavailable" or "a stored
 * row no longer decodes". The previous `Effect<Briefing, Error>` erased all three into
 * one unusable channel.
 */
export class BriefingError extends Schema.TaggedError<BriefingError>()(
  "BriefingError",
  { reason: Schema.Literals(["unknown_intent"]), intentId: Schema.String },
) {
  override get message(): string {
    return `${this.reason}: ${this.intentId}`;
  }
}

/**
 * Builds a briefing for one intent.
 *
 * `limit` caps included observations; anything dropped is listed in
 * `omittedObservationIds` and flips `truncated`.
 *
 * **The default is 100, raised from 20.** Twenty was chosen when a target held a
 * handful of observations and the question was whether a briefing rendered at all.
 * It is the wrong number now for a reason the briefing itself makes visible: past the
 * cap an observation is reduced to an id in `omittedObservationIds`, so a session is
 * told that something was recorded and not what it said. A fresh session choosing a
 * sensible follow-up is the thing this function exists for, and it cannot do that
 * against ids. A hundred is still a bound rather than "everything" — `truncated`
 * keeps meaning what it means, and a target that exceeds it wants summarisation,
 * which is a different mechanism than a larger number.
 *
 * Callers that need a tighter briefing pass one; nothing in the application does, and
 * the tests that exercise truncation pass 1 or 2 so they stay independent of this.
 */
export const buildBriefing = Effect.fn("buildBriefing")(function* (
  intentId: string,
  limit = 100,
) {
  const store = yield* ObservationStore;
  const intent = yield* store.loadIntent(intentId);
  if (intent === undefined) {
    return yield* new BriefingError({ reason: "unknown_intent", intentId });
  }
  const all = yield* store.observationsForIntent(intentId);
  const dimensions = yield* store.dimensionsForIntent(intentId);
  const links = yield* store.dimensionLinksForIntent(intentId);
  const schedules = yield* store.dimensionSchedulesForIntent(intentId);
  const sequence = yield* store.currentSequence;

  // Selection is newest-first: a later observation qualifies an earlier one, so when a
  // briefing must truncate, the qualifying evidence is what a planner needs most.
  const newestFirst = [...all].sort((a, b) => b.sequence - a.sequence);
  const selected = newestFirst.slice(0, limit);
  const dropped = newestFirst.slice(limit);
  // Presentation is oldest-first, which is a separate decision from selection. See the
  // prefix-stability note in this module's header: rendering ascending is what makes a
  // later briefing an extension of an earlier one instead of a reshuffle of it.
  const bySequence = (a: Observation, b: Observation) =>
    a.sequence - b.sequence;
  const included = [...selected].sort(bySequence);
  const omitted = [...dropped].sort(bySequence);
  const includedIds = new Set(included.map((item) => item.observationId));

  return {
    targetId: intent.targetId,
    intentId: intent.intentId,
    goal: intent.goal,
    intent: intent.question,
    preparedAtSequence: sequence,
    observations: included,
    omittedObservationIds: omitted.map((item) => item.observationId),
    truncated: omitted.length > 0,
    // Over everything the intent holds, not just what fitted: truncating the body
    // must not drop a question.
    openQuestions: openQuestionsOf(
      all,
      dimensions,
      links,
      schedules,
      includedIds,
    ),
  } satisfies Briefing;
});

/**
 * Every recorded untested dimension under one intent, with what has been recorded
 * against it and what has been scheduled for it.
 *
 * Four properties this has that the string list it replaces did not:
 *
 * - **Each question is a row with its own identity** (migration `0008`), printed under
 *   the wire alias a worker copies, so a later observation can name exactly the one it
 *   took on and the write boundary can resolve the alias to that identity.
 * - **Nothing is matched by wording.** A dimension is addressed when a stored link says
 *   so and never otherwise. Two observations that happened to record the same sentence
 *   recorded two separate questions and stay two, because collapsing them would decide
 *   on a planner's behalf that they mean the same thing.
 * - **Addressed is not resolved.** `addressedWithEvidence` means a later observation
 *   named this dimension and reached a positive or negative result relative to *its own*
 *   claim. Whether that settles this question is a judgement nothing here makes.
 * - **Scheduled is not addressed.** An intent that declared this dimension makes it
 *   `scheduled`: work is out for it. That is derived from the declaration and the
 *   declaring intent's attempts on every read, never stored, so it cannot be left
 *   standing after the work it describes has finished.
 *
 * Order is graph order — newest raising observation first, then position — and is
 * deliberately independent of status, so the array does not reshuffle as work lands.
 * Grouping for a reader is {@link renderBriefing}'s business.
 */
export const openQuestionsOf = (
  observations: readonly Observation[],
  dimensions: readonly StoredDimension[],
  links: readonly DimensionLink[],
  schedules: readonly DimensionScheduleRow[] = [],
  includedIds: ReadonlySet<string> = new Set(
    observations.map((item) => item.observationId),
  ),
): readonly OpenQuestion[] => {
  const byId = new Map(
    observations.map((item) => [item.observationId, item] as const),
  );
  const reference = (observation: Observation): ObservationReference => ({
    observationId: observation.observationId,
    sequence: observation.sequence,
    outcome: observation.outcome,
    ...(observation.inconclusiveReason === undefined
      ? {}
      : { inconclusiveReason: observation.inconclusiveReason }),
    includedInBriefing: includedIds.has(observation.observationId),
  });

  const addressedBy = new Map<string, ObservationReference[]>();
  for (const link of links) {
    // Built from the link's own join, not from a lookup in this intent's rows. Since the
    // same-intent rule relaxed (migration `0009`) an observation under a *sibling*
    // intent may address a dimension of this one, and it is not among these rows — a
    // reader that resolved the addresser locally would drop that link and report the
    // question as untouched, which is the opposite of what happened.
    const existing = addressedBy.get(link.dimensionId) ?? [];
    existing.push({
      observationId: link.observationId,
      sequence: link.addressingSequence,
      outcome: link.addressingOutcome,
      ...(link.addressingInconclusiveReason === null
        ? {}
        : { inconclusiveReason: link.addressingInconclusiveReason }),
      includedInBriefing: includedIds.has(link.observationId),
    });
    addressedBy.set(link.dimensionId, existing);
  }

  const scheduledBy = new Map<string, DimensionSchedule[]>();
  for (const schedule of schedules) {
    const existing = scheduledBy.get(schedule.dimensionId) ?? [];
    existing.push(scheduleOf(schedule));
    scheduledBy.set(schedule.dimensionId, existing);
  }

  const sequenceOf = (observationId: string) =>
    byId.get(observationId)?.sequence ?? 0;
  const ordered = [...dimensions].sort(
    (a, b) =>
      sequenceOf(b.observationId) - sequenceOf(a.observationId) ||
      a.position - b.position,
  );

  return ordered.flatMap((dimension): readonly OpenQuestion[] => {
    const raising = byId.get(dimension.observationId);
    // Cannot happen — the query joins dimensions to this intent's observations — so a
    // miss is skipped rather than rendered as a question with no provenance.
    if (raising === undefined) return [];
    const addressers = [...(addressedBy.get(dimension.dimensionId) ?? [])].sort(
      (a, b) => a.sequence - b.sequence,
    );
    const scheduled = scheduledBy.get(dimension.dimensionId) ?? [];
    return [
      {
        address: dimension.address,
        dimension: dimension.text,
        ...(dimension.about === undefined ? {} : { about: dimension.about }),
        raisedBy: reference(raising),
        status: statusOf(addressers, scheduled),
        addressedBy: addressers,
        scheduledBy: scheduled,
      },
    ];
  });
};

/**
 * One declaration, with the count turned into the fact a reader needs.
 *
 * `attemptsOpen` is true while an attempt on the declaring intent is `running` or
 * `uncertain` — the two statuses no definite answer has been reached about — **and** for
 * an intent with no attempt at all. The second case is deliberate and is the reading
 * §17 leaves open: an intent created and not yet dispatched has work outstanding, not
 * work that finished. Treating zero attempts as "all settled" would publish a question
 * as open the moment a planner scheduled it, which is the duplicate-intent round this
 * column exists to prevent. The cost is stated as a limitation: nothing here expires an
 * intent that is never dispatched.
 */
const scheduleOf = (row: DimensionScheduleRow): DimensionSchedule => ({
  intentId: row.intentId,
  question: row.question,
  attemptsOpen: row.attemptsTotal === 0 || row.attemptsOpen > 0,
  attemptsTotal: row.attemptsTotal,
});

/**
 * The status of one question from its addressers and its declarations alone.
 *
 * Addressing wins over scheduling: once an observation has named the dimension, what it
 * found is more informative than the fact that somebody set out to find it. An
 * `inconclusive` addressing observation is work that happened and decided nothing, which
 * is a different state from untouched and must not be reported as progress on the claim.
 * One addresser with a positive or negative outcome is enough to move the question to
 * `addressedWithEvidence`; several inconclusive ones never are.
 *
 * With no addresser, a declaration whose work is still outstanding makes it `scheduled`.
 * A declaration whose every attempt has settled without an addressing observation does
 * **not**: the question falls back to `uninvestigated`, carrying the declarations in
 * `scheduledBy` so a reader can see somebody tried.
 */
const statusOf = (
  addressers: readonly ObservationReference[],
  scheduled: readonly DimensionSchedule[] = [],
): FollowUpStatus => {
  if (addressers.length > 0) {
    return addressers.some((item) => item.outcome !== "inconclusive")
      ? "addressedWithEvidence"
      : "addressedInconclusive";
  }
  return scheduled.some((item) => item.attemptsOpen)
    ? "scheduled"
    : "uninvestigated";
};

const list = (values: readonly string[], fallback = "none recorded"): string =>
  values.length > 0 ? values.join("; ") : fallback;

const window = (start: number, end: number): string =>
  `${new Date(start).toISOString()} .. ${new Date(end).toISOString()}`;

/**
 * Renders one case: who acted, what they owned, and what each step actually saw.
 *
 * Actions are numbered in the order they were performed and each names its actor, so
 * the association between an identity, an endpoint and a response cannot be lost the
 * way it was when one observation had a single `clientIdentity` string.
 */
const renderTestCase = (testCase: ObservationTestCase): readonly string[] => {
  const lines: string[] = [
    ``,
    `  case ${testCase.id}: ${testCase.purpose}`,
    `    configuration: ${testCase.configuration}`,
    `    window: ${window(testCase.windowStart, testCase.windowEnd)}`,
    `    test bounds: ${testCase.testBounds}`,
    `    actors:`,
  ];
  for (const actor of testCase.actors) {
    lines.push(
      `      ${actor.id}: account=${actor.account ?? "none (unauthenticated)"}` +
        ` role=${actor.role ?? "unknown/not applicable"}` +
        ` identified by ${actor.clientIdentity}`,
    );
  }
  if (testCase.relationships.length > 0) {
    lines.push(`    relationships:`);
    for (const relationship of testCase.relationships) {
      lines.push(
        `      ${relationship.subject} --${relationship.relation}--> ${relationship.object}`,
      );
    }
  }
  lines.push(`    actions, in the order performed:`);
  testCase.actions.forEach((action, index) => {
    lines.push(
      `      ${index + 1}. [${action.actorId}] ${action.method} ${action.endpoint}` +
        ` (${action.requestCount} request${action.requestCount === 1 ? "" : "s"})`,
      `         did: ${action.description}`,
      `         observed: ${action.observedBehavior}`,
    );
    if (action.evidenceRefs.length > 0) {
      lines.push(`         evidence: ${action.evidenceRefs.join(", ")}`);
    }
  });
  lines.push(`    case limitations: ${list(testCase.limitations)}`);
  return lines;
};

/**
 * Renders a case-based observation: the arrangement its cases share, then each case.
 *
 * This is the `caseBased` arm of the union, paired with {@link renderSummary}; the two
 * are what `renderBriefing` dispatches between. Only `setup` and the case count live
 * here, because they are the observation's, not any one case's — the interior of a case
 * is {@link renderTestCase}.
 */
const renderCaseBased = (
  observation: CaseBasedObservation,
): readonly string[] => [
  `- setup: ${observation.setup}`,
  `- cases (${observation.cases.length}), each a distinct test of the one claim above:`,
  ...observation.cases.flatMap(renderTestCase),
];

/**
 * Renders a summary-format observation, labelled as such.
 *
 * The label is not decoration. These rows have one `clientIdentity` string that may
 * describe several identities in sequence and one `requestCount` that is a total across
 * all of them, so a reader must not read them as if they were a single-actor case.
 */
const renderSummary = (observation: SummaryObservation): readonly string[] => [
  `- RECORD FORMAT: summary (one prose record, recorded before observations carried cases).`,
  `  Its conditions are a single prose description, which may cover more than one`,
  `  identity, and its request count is one total across all of them. It has not been`,
  `  split into actors or per-step counts, because that allocation was never recorded.`,
  `- conditions:`,
  `    endpoint: ${observation.conditions.endpoint}`,
  `    account: ${observation.conditions.account}`,
  `    client identity: ${observation.conditions.clientIdentity}`,
  `    method: ${observation.conditions.method}`,
  `    configuration: ${observation.conditions.configuration}`,
  `    requests issued (total): ${observation.conditions.requestCount}`,
  `    window: ${window(observation.conditions.windowStart, observation.conditions.windowEnd)}`,
  `- observed behavior: ${observation.observedBehavior}`,
  ...(observation.evidenceRefs.length > 0
    ? [`- evidence refs: ${observation.evidenceRefs.join(", ")}`]
    : []),
];

/**
 * The assets an observation linked (goal port G1), one line per relation: `tested` first,
 * each asset by id and identity. Nothing for an observation without links — every one
 * recorded before them — so its block reads as it always did. Recorded with the observation
 * and never changed, so the line keeps a briefing's prefix stable.
 */
const observationAssetLines = (observation: Observation): readonly string[] => {
  const links = observation.assets ?? [];
  const line = (relation: "tested" | "used", label: string) => {
    const named = links.filter((link) => link.relation === relation);
    return named.length === 0
      ? []
      : [
          `- ${label}: ${named.map((link) => `${link.identity} [${link.assetId}]`).join("; ")}`,
        ];
  };
  return [
    ...line("tested", "assets tested"),
    ...line("used", "assets used (needed, not tested)"),
  ];
};

/**
 * One observation's block, minus its heading line.
 *
 * Exported because the goal briefing renders the same observation the same way
 * (`briefing/goalBriefing.ts`), and an observation shown two ways would mean two things to
 * audit. Only the heading differs between the two callers — the goal briefing names the
 * intent in it — so the heading is each caller's and everything under it is here.
 *
 * `limitations` is the last line deliberately. It qualifies what this observation
 * established, so it is part of the evidence and immutable with it. The dimensions it left
 * untested are *forward* work, their visibility changes as they are addressed or disposed
 * of, and they are therefore rendered once in the volatile tail — see
 * {@link renderOpenQuestions} and the note above {@link PREPARATION_HEADING}.
 */
export const observationBody = (
  observation: Observation,
): readonly string[] => [
  // An inconclusive outcome with its reason (findings loop F1), when it names one.
  `- outcome: ${outcomeOf(observation)} — relative to the tested claim only`,
  // Thin briefing 1: the worker's one line, when it wrote one (every observation recorded
  // before `0022` has none, and is not given one).
  ...(observation.resultLine === null
    ? []
    : [`- result (worker's words): ${observation.resultLine}`]),
  `- tested claim: ${observation.testedClaim}`,
  ...observationAssetLines(observation),
  ...(observation._tag === "caseBased"
    ? renderCaseBased(observation)
    : renderSummary(observation)),
  `- worker interpretation (not established fact): ${observation.interpretation}`,
  `- limitations: ${list(observation.limitations)}`,
];

/**
 * Renders a briefing as the text a fresh session receives.
 *
 * Each observation keeps its tested claim, outcome, cases, bounds and limitations side
 * by side. Counts are deliberately not summarised into a verdict: one negative
 * observation must not read as "this intent is settled" (DECISIONS.md §4).
 */
export const renderBriefing = (briefing: Briefing): string => {
  // Nothing above the first observation may depend on how much has been recorded.
  // A count or a sequence number here would change on every write and move every byte
  // after it, which is the whole of what prefix stability costs to lose.
  const lines: string[] = [
    `# Investigation briefing`,
    ``,
    `This is the complete record for this intent; there is no prior conversation to consult.`,
    ``,
    `Target: ${briefing.targetId}`,
    `Goal (broad objective, NOT settled by any single observation below):`,
    `  ${briefing.goal}`,
    `Intent (the actionable direction): ${briefing.intentId}`,
    `  ${briefing.intent}`,
    ``,
    `## Recorded observations, oldest first`,
  ];

  if (briefing.observations.length === 0) {
    lines.push(``, `None recorded yet.`);
  }

  for (const observation of briefing.observations) {
    lines.push(
      ``,
      `### ${observation.observationId} (sequence ${observation.sequence})`,
      ...observationBody(observation),
    );
  }

  // Everything from here down restates the whole record and therefore changes whenever
  // anything is recorded. It is last so that what precedes it does not.
  lines.push(
    ``,
    PREPARATION_HEADING,
    `Prepared from control-plane state at graph sequence ${briefing.preparedAtSequence}.`,
    `Observations above: ${briefing.observations.length} of ${String(
      briefing.observations.length + briefing.omittedObservationIds.length,
    )} recorded for this intent.`,
  );

  if (briefing.truncated) {
    lines.push(
      ``,
      `## Disclosed omissions`,
      `This briefing was truncated. The graph also holds these observations, omitted here:`,
      ...briefing.omittedObservationIds.map((id) => `- ${id}`),
      `Their absence above does not mean the graph lacks them.`,
    );
  }

  lines.push(``, ...renderOpenQuestions(briefing.openQuestions));

  return lines.join("\n");
};

const STATUS_HEADINGS: ReadonlyArray<
  readonly [FollowUpStatus, string, string]
> = [
  [
    "uninvestigated",
    "Uninvestigated",
    "nothing has been recorded against these. Where one names an intent below, that intent tried and settled without recording an answer \u2014 so the question is open again, not untouched.",
  ],
  [
    "scheduled",
    "Scheduled",
    "an intent was created saying it addresses these, and its work has not settled. Nothing has been recorded against them yet, so do not treat them as answered \u2014 but another intent for the same question would duplicate work already out.",
  ],
  [
    "addressedInconclusive",
    "Addressed, still undecided",
    "an observation took these on and could not decide them. Work happened; the question is open.",
  ],
  [
    "addressedWithEvidence",
    "Addressed with evidence",
    "an observation took these on and reached a result relative to its own claim. That is not the same as settled \u2014 read the observation and judge.",
  ],
];

/**
 * Renders the addressable open questions, grouped by how far each has been taken.
 *
 * Exported for the goal briefing, which groups the goal's whole tail by the same four
 * statuses with the same wording. What is *not* shared with it is the selection: these
 * lines describe questions somebody else chose.
 *
 * Every question prints its address, because that address is what a worker has to send
 * back in `addresses_dimensions` to claim it. Guessing is not an option by design: an
 * address that does not resolve is refused at the write boundary, so the briefing is
 * the only place a worker can get one.
 */
export const renderOpenQuestions = (
  questions: readonly OpenQuestion[],
  options: {
    /**
     * Fold each `addressedWithEvidence` question to one line naming the observations that
     * addressed it (goal-loop slice 6c §6, goal port D1): the goal briefing does, so the
     * planner reads the questions still open in full and the answered ones at a glance. The
     * observations themselves are each named on one line in the goal briefing, one
     * `read_observation` away (thin briefing 2).
     */
    readonly foldAddressedWithEvidence?: boolean;
    /**
     * Print how to take a question on and what each grouping means (default). The goal
     * briefing does not (thin briefing 3): its readers have those rules in their role
     * protocol (`RECORD_READING_RULES`), so it prints the headings and the questions. A
     * worker's intent briefing keeps them — the worker's protocol does not carry them.
     */
    readonly explain?: boolean;
    /**
     * What the raising observation found, on one line (thin briefing B2): its outcome and
     * its result line, or its tested claim when it has none — so the gap reads beside the
     * finding that named it. The goal briefing passes it, built from its observation index;
     * returning `undefined` (or omitting the option) keeps the sequence-and-outcome line.
     */
    readonly raisedByContext?: (observationId: string) => string | undefined;
    /**
     * How many questions there are when `questions` is a selection of them (ST3c, item 9):
     * the heading counts both, and a last line counts the rest and names the read that
     * lists every one. Absent: `questions` is all of them.
     */
    readonly total?: number | undefined;
  } = {},
): readonly string[] => {
  const explain = options.explain !== false;
  const notIncluded = (raised: boolean): string =>
    raised
      ? " \u2014 that observation is NOT included above; it is omitted from this briefing, not absent from the graph"
      : " \u2014 omitted from this briefing";
  const total = options.total ?? questions.length;
  if (total === 0) {
    return [`## Open questions carried forward`, ``, `- none recorded`];
  }
  const lines: string[] = [
    `## Open questions carried forward (${
      total === questions.length
        ? String(total)
        : `${String(total)}; ${String(questions.length)} listed here`
    })`,
  ];
  if (explain)
    lines.push(
      ``,
      `Each is one dimension an observation recorded as untested, with the address you must`,
      `use to say you are taking it on. To address one, put its exact address in the`,
      `\`addresses_dimensions\` field of the observation you record. An address that does not`,
      `resolve is refused, and nothing is inferred from wording \u2014 if you do not name it,`,
      `it stays open.`,
      ``,
      // True until §17's `0009_dimension_dispositions` lands, and false the moment it
      // does: a planner will then be able to retire a question as `subsumed` or
      // `withdrawn`. Rewrite this to say that a retired question leaves this list but not
      // the record — naming who retired it, on what basis, and that a later observation
      // or a human can reopen it. A retirement nothing discloses is indistinguishable
      // from a question that was never raised.
      `Nothing in this system closes a question. These groupings say what has been recorded`,
      `against each one, not whether it is settled.`,
    );
  for (const [status, heading, note] of STATUS_HEADINGS) {
    const group = questions.filter((question) => question.status === status);
    if (group.length === 0) continue;
    lines.push(``, `### ${heading} (${group.length})`);
    if (explain) lines.push(note);
    if (
      status === "addressedWithEvidence" &&
      options.foldAddressedWithEvidence === true
    ) {
      lines.push(``);
      for (const question of group)
        lines.push(
          `- [${question.address}] addressed with evidence by ${question.addressedBy
            .map(
              (addresser) =>
                `${addresser.observationId} (${outcomeOf(addresser)})${addresser.includedInBriefing ? "" : notIncluded(false)}`,
            )
            .join(", ")}`,
        );
      continue;
    }
    for (const question of byAbout(group)) {
      const raised = question.raisedBy;
      const context = options.raisedByContext?.(raised.observationId);
      lines.push(
        ``,
        `- [${question.address}] ${question.dimension}`,
        ...(question.about === undefined ? [] : [`  about ${question.about}`]),
        (context === undefined
          ? `  raised by ${raised.observationId} (sequence ${String(raised.sequence)}, outcome ${outcomeOf(raised)})`
          : `  raised by ${raised.observationId} · ${context}`) +
          `${raised.includedInBriefing ? "" : notIncluded(true)}`,
      );
      for (const addresser of question.addressedBy) {
        lines.push(
          `  addressed by ${addresser.observationId} (sequence ${String(addresser.sequence)}, outcome ${outcomeOf(addresser)})` +
            `${addresser.includedInBriefing ? "" : notIncluded(false)}`,
        );
      }
      // Printed under both `scheduled` and `uninvestigated`, because the same fact means
      // different things in the two places: work is out, or work was out and came back
      // with nothing. A declaration that is neither is not a state this derives.
      for (const schedule of question.scheduledBy) {
        lines.push(`  ${scheduleLine(schedule)}`);
      }
    }
  }
  if (total > questions.length)
    lines.push(``, leftOutLine(total - questions.length, "open question"));
  return lines;
};

/**
 * One grouping's questions with those about one node together (encv), each run where its
 * first question stood: a planner judges questions on one member side by side. A question
 * about nothing named keeps its place.
 */
const byAbout = (
  questions: readonly OpenQuestion[],
): readonly OpenQuestion[] => {
  const runs = new Map<string, OpenQuestion[]>();
  const order: OpenQuestion[][] = [];
  for (const question of questions) {
    if (question.about === undefined) {
      order.push([question]);
      continue;
    }
    const run = runs.get(question.about);
    if (run !== undefined) run.push(question);
    else {
      const fresh = [question];
      runs.set(question.about, fresh);
      order.push(fresh);
    }
  }
  return order.flat();
};

/**
 * The line under a list a briefing fitted to a task's size (ST3c, item 9): how many it left
 * out, why, and the read — with its arguments — that lists every one (ST4b, item 1:
 * `list_observations` answers in pages).
 */
export const leftOutLine = (
  count: number,
  what: "open question" | "observation",
): string =>
  `… ${String(count)} more ${what}${count === 1 ? " is" : "s are"} not listed here, so that this task reaches you in one piece: ${
    what === "open question"
      ? "list_open_questions() lists every one with its address, oldest first, a page at a time: call it again with after set to the cursor each page answers until remaining is 0"
      : "list_observations() lists every one, oldest first, a page at a time: call it again with after set to the cursor each page answers until remaining is 0. read_observation(observation_id) reads one in full"
  }.`;

/**
 * An observation's outcome as a briefing line says it (findings loop F1): the word, and for
 * an inconclusive one that names its reason, the reason after it — `inconclusive
 * (rate-limited)`. Exported for the goal briefing, so both say it one way.
 */
export const outcomeOf = (entry: {
  readonly outcome: string;
  readonly inconclusiveReason?: InconclusiveReason | undefined;
  /** Its worker's model refused part of the test (round workerfb1): said beside the word. */
  readonly workerRefused?: true | undefined;
}): string =>
  `${withInconclusiveReason(entry.outcome, entry.inconclusiveReason)}${entry.workerRefused === true ? `, ${WORKER_REFUSED_MARK}` : ""}`;

/** One intent that declared it addresses a question, as Open questions words it. */
const scheduleLine = (
  schedule: OpenQuestion["scheduledBy"][number],
  answered = false,
): string =>
  `${schedule.attemptsOpen ? "work is out" : "was taken on"} under intent ${schedule.intentId}` +
  ` (${String(schedule.attemptsTotal)} attempt${schedule.attemptsTotal === 1 ? "" : "s"}` +
  `${schedule.attemptsOpen ? ", not settled" : answered ? ", settled" : ", all settled with no answer recorded"}): ${schedule.question}`;

/**
 * The untested dimensions one observation raised, each with its address and where it stands
 * now — its Open questions heading, who addressed it and which intents took it on — for
 * `read_observation` (goal port G2 fix 2, G2 review 2 L3).
 *
 * {@link observationBody} leaves them out on purpose: they are forward work, and a
 * briefing lists them once, under Open questions. But an observation the goal briefing
 * names on one line is read on its own, and a record that stops at its limitations reads as one that raised nothing — a
 * goal agent told the operator exactly that. So the read appends them, and says "none" only
 * when there are none.
 */
export const raisedDimensionLines = (
  observationId: string,
  questions: readonly OpenQuestion[],
  /**
   * Another goal's observation, read through a link (ST4b, ST4 review 2 RV2-N1): its
   * dimensions are listed without the address a reader could not take them on by.
   */
  ofGoal?: string,
): readonly string[] => {
  const raised = questions.filter(
    (question) => question.raisedBy.observationId === observationId,
  );
  if (raised.length === 0) return [`- untested dimensions it raised: none`];
  const headings = new Map(
    STATUS_HEADINGS.map(([status, heading]) => [status, heading] as const),
  );
  const lines = [
    ofGoal === undefined
      ? `- untested dimensions it raised (${String(raised.length)}), each as it stands now:`
      : `- untested dimensions it raised (${String(raised.length)}), each as it stands now in goal ${ofGoal}, whose to take on they are:`,
  ];
  for (const question of raised) {
    lines.push(
      `  - ${ofGoal === undefined ? `[${question.address}] ` : ""}${question.dimension} — ${headings.get(question.status) ?? question.status}`,
    );
    if (question.about !== undefined) lines.push(`    about ${question.about}`);
    for (const addresser of question.addressedBy)
      lines.push(
        `    addressed by ${addresser.observationId} (sequence ${String(addresser.sequence)}, outcome ${outcomeOf(addresser)})`,
      );
    // An addressed question has its answer above; "no answer recorded" would contradict it
    // (G2 review 3 L1).
    const answered =
      question.status === "addressedWithEvidence" ||
      question.status === "addressedInconclusive";
    for (const schedule of question.scheduledBy)
      lines.push(`    ${scheduleLine(schedule, answered)}`);
  }
  return lines;
};
