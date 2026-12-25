/**
 * The goal briefing against real stored rows, across more than one intent.
 *
 * What is checked here is what the ruling promises and what a planner cannot verify for
 * itself. A briefing that quietly dropped the oldest evidence, that grouped it by intent
 * instead of ordering it, that reported a dimension as untouched when a sibling intent had
 * work out for it, or that collapsed two separately recorded dimensions into one because
 * they read alike, would all look like perfectly good briefings — the failure is invisible
 * from inside the text. So each is pinned: nothing omitted, one ascending order across the
 * goal, one row per dimension identity with its state taken from the whole goal, a refusal
 * rather than a shortened brief at the ceiling, and a stable prefix that holds with no
 * caveat.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Result } from "effect";

import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { WorkerActivity, makeWorkerActivity } from "../run/workerActivity";
import {
  DEFAULT_GOAL_BRIEFING_MAX_CHARS,
  GoalBriefingError,
  GoalBriefingTooLarge,
  buildGoalBriefing,
  butlerHasWork,
  renderButlerInbox,
  renderGoalBriefing,
} from "./goalBriefing";

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-goal-briefing-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const TARGET = "target-1";
const GOAL = "goal-1";
const OBJECTIVE =
  "Determine whether authentication rate limits can be bypassed.";
const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET };

type Store = ObservationStore["Service"];

/** The attempt authority for one worker on one intent. */
const callerFor = (intentId: string, attemptId: string): AttemptCaller => ({
  _tag: "attempt",
  callerScope: `${TARGET}/${attemptId}`,
  targetId: TARGET,
  intentId,
  attemptId,
  harnessSessionId: `ses_${attemptId}`,
  workerId: "worker-1",
  attemptFence: 0,
});

/**
 * Adds one intent of the goal with an attempt of its own, and hands back its caller.
 *
 * `seedAttempt` is `ON CONFLICT(id) DO NOTHING` throughout, so calling it a second time
 * for the same goal writes only the new intent and attempt — which is what makes a
 * multi-intent goal cheap to build here.
 */
const seedIntent = (store: Store, intentId: string, question: string) =>
  Effect.as(
    store.seedAttempt({
      targetId: TARGET,
      goalId: GOAL,
      goal: OBJECTIVE,
      intentId,
      question,
      attemptId: `attempt-${intentId}`,
      workerId: "worker-1",
      harnessInstanceId: "claude-code",
      providerId: "openai",
      modelId: "gpt-5.6-sol",
      modelOptions: null,
      harnessSessionId: `ses_attempt-${intentId}`,
    }),
    callerFor(intentId, `attempt-${intentId}`),
  );

/**
 * A goal opened by name, so the briefing has a real label and objective to print.
 *
 * `openGoal` runs before any `seedAttempt`, which would otherwise mint an unnamed goal
 * row and win the `ON CONFLICT DO NOTHING`.
 */
const withGoal = <A, E>(
  use: (store: Store) => Effect.Effect<A, E, ObservationStore>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        yield* openStartedGoal(store, HOST, {
          operationId: "open-goal-1",
          goalId: GOAL,
          title: OBJECTIVE,
        });
        return yield* use(store);
      }).pipe(Effect.provide(ObservationStore.layer(newDatabasePath()))),
    ),
  );

describe("buildGoalBriefing", () => {
  test("an unknown goal is a tagged error, not an empty briefing", async () => {
    const outcome = await withGoal(() =>
      Effect.result(buildGoalBriefing("goal-does-not-exist")),
    );
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toBeInstanceOf(GoalBriefingError);
      expect(outcome.failure).toMatchObject({
        _tag: "GoalBriefingError",
        reason: "unknown_goal",
        goalId: "goal-does-not-exist",
      });
    }
  });

  test("an empty goal says the graph knows nothing yet, and is not an error", async () => {
    const prepared = await withGoal(() => buildGoalBriefing(GOAL));

    expect(prepared.briefing.intents).toEqual([]);
    expect(prepared.briefing.index).toEqual([]);
    // Every section heading is there with its "none" line (thin briefing 2).
    expect(prepared.rendered).toContain(
      "## Observations (0)\n\n- none recorded yet",
    );
    expect(prepared.rendered).toContain(
      "## API structure\n\n- none: nothing is recorded of this target's API yet. Nodes appear when an asset or an observation is recorded.",
    );
    // The objective is the goal's own title, printed above anything that moves.
    expect(prepared.rendered).toContain(OBJECTIVE);
    expect(prepared.rendered).toContain(
      "Nothing has been recorded under this goal yet",
    );
    expect(prepared.rendered).toContain("no intents");
    expect(prepared.rendered).toContain("- none created yet");
    expect(prepared.rendered).toContain("- none recorded");
  });

  test("how the goal ends is in the briefing: the checkbox and each criterion set, an empty one left out, and an edit reaches the next briefing (round goaldef)", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        const plain = yield* buildGoalBriefing(GOAL);
        const agent = {
          _tag: "goal" as const,
          callerScope: `${TARGET}/goal/${GOAL}/gs-1`,
          targetId: TARGET,
          goalId: GOAL,
          goalSessionId: "gs-1",
        };
        yield* store.editGoal(agent, {
          positiveCriterion:
            "Request 11 under a rotated header is answered 401, not 429.",
        });
        const positive = yield* buildGoalBriefing(GOAL);
        yield* store.editGoal(agent, {
          endsOnFinding: false,
          positiveCriterion: "",
          negativeCriterion: "Every header variant is counted against one key.",
        });
        const knowledge = yield* buildGoalBriefing(GOAL);
        return { plain, positive, knowledge };
      }),
    );
    // A goal with no definition given: it ends on a finding, and no criterion line.
    expect(read.plain.rendered).toContain(
      `  ${OBJECTIVE}\nHow this goal ends:\n  Ends on a finding: yes. It closes met only on an accepted finding.\n`,
    );
    expect(read.plain.rendered).not.toContain("End it as a confident");
    expect(read.plain.briefing.endsOnFinding).toBe(true);
    // The next briefing after an edit carries it.
    expect(read.positive.rendered).toContain(
      "  End it as a confident positive when: Request 11 under a rotated header is answered 401, not 429.",
    );
    expect(read.positive.rendered).not.toContain("confident negative");
    expect(read.positive.briefing.positiveCriterion).toBe(
      "Request 11 under a rotated header is answered 401, not 429.",
    );
    expect(read.knowledge.rendered).toContain(
      "  Ends on a finding: no. This is a knowledge goal: it can close met with no finding.",
    );
    expect(read.knowledge.rendered).toContain(
      "  End it as a confident negative when: Every header variant is counted against one key.",
    );
    expect(read.knowledge.rendered).not.toContain("confident positive");
    expect(read.knowledge.briefing.endsOnFinding).toBe(false);
  });

  test("a goal whose intents have recorded nothing lists them and says there is no evidence", async () => {
    const prepared = await withGoal((store) =>
      Effect.gen(function* () {
        yield* seedIntent(store, "intent-1", "Probe the per-client limiter.");
        yield* seedIntent(store, "intent-2", "Probe the per-account limiter.");
        return yield* buildGoalBriefing(GOAL);
      }),
    );

    expect(prepared.briefing.index).toEqual([]);
    expect(prepared.briefing.intents.map((entry) => entry.intentId)).toEqual([
      "intent-1",
      "intent-2",
    ]);
    expect(prepared.rendered).toContain("Intents already under this goal (2)");
    expect(prepared.rendered).toContain("Probe the per-account limiter.");
    expect(prepared.rendered).toContain(
      "Nothing has been recorded under this goal yet",
    );
    expect(prepared.rendered).toContain("the intents listed above");
  });

  test("nothing is dropped: every observation of every intent is named on its line, and none prints a body (thin briefing 2)", async () => {
    const prepared = await withGoal((store) =>
      Effect.gen(function* () {
        const first = yield* seedIntent(
          store,
          "intent-1",
          "Per-client limiter.",
        );
        const second = yield* seedIntent(
          store,
          "intent-2",
          "Per-account limiter.",
        );
        const third = yield* seedIntent(store, "intent-3", "Window rollover.");
        for (const [caller, count] of [
          [first, 4],
          [second, 3],
          [third, 2],
        ] as const) {
          for (let index = 0; index < count; index += 1) {
            yield* store.recordObservation(
              caller,
              multiCaseInput({
                operationId: `${caller.intentId}-${String(index)}`,
                testedClaim: `claim ${caller.intentId} #${String(index)}`,
              }),
            );
          }
        }
        return yield* buildGoalBriefing(GOAL);
      }),
    );

    expect(prepared.briefing.index).toHaveLength(9);
    // Each one named by its line; none of them links an asset, so the API structure says so and
    // every section is still there.
    for (const entry of prepared.briefing.index) {
      expect(prepared.rendered).toContain(`- ${entry.observationId} · `);
    }
    expect(prepared.rendered).toContain(
      "Observations named: 9. Full records: read_observation(observation_id).",
    );
    expect(prepared.rendered).toContain("## Observations (9)");
    expect(prepared.rendered).toContain(
      "## API structure\n\n- none: nothing is recorded of this target's API yet. Nodes appear when an asset or an observation is recorded.",
    );
    expect(prepared.rendered).not.toContain("## Records");
    // No body: the per-case detail is one read_observation away.
    expect(prepared.rendered).not.toContain("case case-rotate:");
  });

  test("an observation recorded while a round runs is in full in the next round's briefing, though its intent settled before that round ended (G2 fix 2, G2 review 2 M1)", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        const worker = yield* seedIntent(store, "intent-1", "Coupon reuse.");
        const before = yield* store.recordObservation(
          worker,
          multiCaseInput({
            operationId: "before",
            testedClaim: "claim before the round",
            outcome: "negative",
          }),
        );
        const briefedAt = {
          sequence: yield* store.currentSequence,
          at: Date.now(),
        };
        yield* store.openRound(HOST, {
          goalId: GOAL,
          roundId: "round-1",
          budget: 1,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
          briefedAt,
        });
        const during = yield* store.recordObservation(
          worker,
          multiCaseInput({
            operationId: "during",
            testedClaim: "claim recorded while the round ran",
            outcome: "negative",
          }),
        );
        yield* store.endChain({
          intentId: "intent-1",
          heldBy: null,
          status: "completed_negative",
          kind: undefined,
          payload: {},
        });
        yield* store.settleRound("round-1", "settled", { _tag: "supervisor" });
        const prepared = yield* buildGoalBriefing(GOAL);
        return { before, during, prepared };
      }),
    );
    const entry = (id: string) =>
      read.prepared.briefing.index.find((each) => each.observationId === id);
    // The round's planner never saw it: new.
    expect(entry(read.during.observationId)?.isNew).toBe(true);
    expect(entry(read.during.observationId)?.intentSettled).toBe(true);
    expect(read.prepared.rendered).toMatch(
      new RegExp(`^- ${read.during.observationId} · .* · new$`, "m"),
    );
    // The one it was briefed with is not.
    expect(entry(read.before.observationId)?.isNew).toBe(false);
  });

  test("observations are one ascending sequence across the goal, not grouped by intent", async () => {
    const prepared = await withGoal((store) =>
      Effect.gen(function* () {
        const first = yield* seedIntent(
          store,
          "intent-1",
          "Per-client limiter.",
        );
        const second = yield* seedIntent(
          store,
          "intent-2",
          "Per-account limiter.",
        );
        // Interleaved on purpose: grouping by intent would reorder exactly this.
        for (const [caller, tag] of [
          [first, "a"],
          [second, "b"],
          [first, "c"],
          [second, "d"],
        ] as const) {
          yield* store.recordObservation(
            caller,
            multiCaseInput({ operationId: `op-${tag}` }),
          );
        }
        return yield* buildGoalBriefing(GOAL);
      }),
    );

    const sequences = prepared.briefing.index.map((entry) => entry.sequence);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    expect(prepared.briefing.index.map((entry) => entry.intentId)).toEqual([
      "intent-1",
      "intent-2",
      "intent-1",
      "intent-2",
    ]);
    // And the Observations section follows the structure rather than re-sorting it.
    const section = prepared.rendered.slice(
      prepared.rendered.indexOf("## Observations"),
      prepared.rendered.indexOf("## API structure"),
    );
    const named = [...section.matchAll(/^- (obs_\S+) · /gm)].map(
      (match) => match[1],
    );
    expect(named).toEqual(
      prepared.briefing.index.map((entry) => entry.observationId),
    );
  });

  test("a dimension declared by a sibling intent is one scheduled row, not two", async () => {
    const outcome = await withGoal((store) =>
      Effect.gen(function* () {
        const first = yield* seedIntent(
          store,
          "intent-1",
          "Per-client limiter.",
        );
        const raiser = yield* store.recordObservation(
          first,
          multiCaseInput({
            operationId: "raise",
            untestedDimensions: ["the per-account limit was never approached"],
          }),
        );
        const address = `${raiser.observationId}#u0`;
        // A second intent of the same goal, declaring that it addresses the dimension the
        // first intent's observation raised. Nothing has been dispatched for it.
        yield* store.addIntent(HOST, {
          operationId: "add-sibling",
          goalId: GOAL,
          intentId: "intent-2",
          question: "Measure the per-account limiter on POST /login.",
          anchorObservationIds: [],
          addressesDimension: address,
        });
        return { address, prepared: yield* buildGoalBriefing(GOAL) };
      }),
    );

    const matching = outcome.prepared.briefing.openQuestions.filter(
      (question) => question.address === outcome.address,
    );
    expect(matching).toHaveLength(1);
    const question = matching[0];
    expect(question?.status).toBe("scheduled");
    expect(question?.scheduledBy.map((entry) => entry.intentId)).toEqual([
      "intent-2",
    ]);
    expect(question?.scheduledBy[0]?.attemptsOpen).toBe(true);
    expect(outcome.prepared.rendered).toContain("### Scheduled (1)");
    expect(outcome.prepared.rendered).toContain(
      "work is out under intent intent-2",
    );
  });

  test("a dimension addressed with evidence folds to one line naming what addressed it; every other state keeps its full entry (slice 6c §6, goal port D1)", async () => {
    const outcome = await withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(store, "intent-1", "Limiter.");
        const raiser = yield* store.recordObservation(
          caller,
          multiCaseInput({
            operationId: "raise",
            untestedDimensions: [
              "the per-account limit was never approached",
              "the IPv6 path was never tried",
            ],
          }),
        );
        const answered = `${raiser.observationId}#u0`;
        const follow = yield* store.recordObservation(
          caller,
          multiCaseInput({
            operationId: "follow-up",
            outcome: "negative",
            untestedDimensions: [],
            addressesDimensions: [answered],
          }),
        );
        return {
          answered,
          open: `${raiser.observationId}#u1`,
          follow: follow.observationId,
          prepared: yield* buildGoalBriefing(GOAL),
        };
      }),
    );
    const rendered = outcome.prepared.rendered;
    expect(rendered).toContain("### Addressed with evidence (1)");
    expect(rendered).toContain(
      `- [${outcome.answered}] addressed with evidence by ${outcome.follow} (negative)`,
    );
    // Folded: its dimension text and "raised by" lines are not repeated there.
    const folded = rendered.slice(
      rendered.indexOf("### Addressed with evidence"),
    );
    expect(folded).not.toContain("the per-account limit was never approached");
    expect(folded).not.toContain("raised by");
    // The question still open keeps its full entry.
    expect(rendered).toContain(
      `- [${outcome.open}] the IPv6 path was never tried`,
    );
  });

  test("an open question's raised-by line carries the raising observation's outcome and result line, or its tested claim when it has none (thin briefing B2)", async () => {
    const outcome = await withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(store, "intent-1", "Limiter.");
        const raiser = yield* store.recordObservation(
          caller,
          multiCaseInput({
            operationId: "raise",
            outcome: "negative",
            resultLine:
              "Request 11 under a rotated X-Client-Id got 429  like the exhausted one.",
            untestedDimensions: ["the IPv6 path was never tried"],
          }),
        );
        return {
          raiser: raiser.observationId,
          prepared: yield* buildGoalBriefing(GOAL),
        };
      }),
    );
    const { raiser, prepared } = outcome;
    expect(prepared.rendered).toContain(
      `- [${raiser}#u0] the IPv6 path was never tried\n` +
        `  raised by ${raiser} · negative · result: Request 11 under a rotated X-Client-Id got 429 like the exhausted one.`,
    );
    // No result line recorded (every observation before 0022): the claim, labelled as such.
    const withoutResult = renderGoalBriefing({
      ...prepared.briefing,
      index: prepared.briefing.index.map((entry) => ({
        ...entry,
        resultLine: null,
      })),
    });
    expect(withoutResult).toContain(
      `  raised by ${raiser} · negative · tested claim: Varying the X-Client-Id header evades the 10-request per-client limit on POST /login.`,
    );
  });

  test("two intents recording the same sentence stay two questions: the join is on identity, not wording", async () => {
    const prepared = await withGoal((store) =>
      Effect.gen(function* () {
        const first = yield* seedIntent(
          store,
          "intent-1",
          "Per-client limiter.",
        );
        const second = yield* seedIntent(
          store,
          "intent-2",
          "Per-account limiter.",
        );
        for (const caller of [first, second]) {
          yield* store.recordObservation(
            caller,
            multiCaseInput({
              operationId: `same-${caller.intentId}`,
              untestedDimensions: ["no window rollover was measured"],
            }),
          );
        }
        return yield* buildGoalBriefing(GOAL);
      }),
    );

    const same = prepared.briefing.openQuestions.filter(
      (question) => question.dimension === "no window rollover was measured",
    );
    // Two rows, two addresses: collapsing them would decide on a planner's behalf that
    // the two observations meant the same thing.
    expect(same).toHaveLength(2);
    expect(new Set(same.map((question) => question.address)).size).toBe(2);
    expect(same.every((question) => question.status === "uninvestigated")).toBe(
      true,
    );
  });

  test("over the ceiling is a refusal naming both numbers, and nothing partial comes back", async () => {
    const outcome = await withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(
          store,
          "intent-1",
          "Per-client limiter.",
        );
        yield* store.recordObservation(
          caller,
          multiCaseInput({ operationId: "op-1" }),
        );
        const full = yield* buildGoalBriefing(GOAL);
        // Under what even the fitted form needs (ST4b fix 1, RV-L1: a ceiling just under
        // the full form now fits it, cut and counted, rather than refusing).
        const refused = yield* Effect.result(buildGoalBriefing(GOAL, 1_000));
        return { full, refused };
      }),
    );

    expect(Result.isFailure(outcome.refused)).toBe(true);
    if (!Result.isFailure(outcome.refused)) return;
    const failure = outcome.refused.failure;
    expect(failure).toBeInstanceOf(GoalBriefingTooLarge);
    expect(failure).toMatchObject({
      _tag: "GoalBriefingTooLarge",
      goalId: GOAL,
      maxChars: 1_000,
    });
    if (!(failure instanceof GoalBriefingTooLarge)) return;
    expect(failure.sizeChars).toBeGreaterThan(1_000);
    expect(failure.sizeChars).toBeLessThanOrEqual(
      outcome.full.briefing.sizeChars,
    );
    // Both figures are in the sentence, not only in the fields.
    expect(failure.message).toContain(String(failure.sizeChars));
    expect(failure.message).toContain("1000");
    // No briefing rode along with the refusal: there is nothing here a caller could
    // mistake for a shortened brief.
    const keys = Object.keys(failure as object);
    for (const forbidden of ["briefing", "rendered", "observations"]) {
      expect(keys).not.toContain(forbidden);
    }
    // Exactly at the ceiling is allowed; the refusal is for exceeding it.
    const exact = await withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(
          store,
          "intent-1",
          "Per-client limiter.",
        );
        yield* store.recordObservation(
          caller,
          multiCaseInput({ operationId: "op-1" }),
        );
        const full = yield* buildGoalBriefing(GOAL);
        return yield* buildGoalBriefing(GOAL, full.briefing.sizeChars);
      }),
    );
    expect(exact.briefing.sizeChars).toBe(exact.rendered.length);
  });

  test("past the ceiling the tab lists every intent on one short line instead of refusing; over that too, it is fitted to the ceiling, observations cut and counted; it refuses only what even that cannot fit (ST4b item 3, fix 1 RV-L1)", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        for (let i = 0; i < 40; i += 1) {
          const caller = yield* seedIntent(
            store,
            `intent-${String(i)}`,
            `Per-client limiter ${String(i)}.`,
          );
          yield* store.recordObservation(
            caller,
            multiCaseInput({ operationId: `op-${String(i)}` }),
          );
        }
        const full = yield* buildGoalBriefing(GOAL);
        const short = yield* buildGoalBriefing(
          GOAL,
          full.briefing.sizeChars - 1,
        );
        const fitted = yield* buildGoalBriefing(
          GOAL,
          short.briefing.sizeChars - 1,
        );
        const refused = yield* Effect.result(buildGoalBriefing(GOAL, 2_000));
        return { full, short, fitted, refused };
      }),
    );
    expect(read.full.briefing.listed).toBeUndefined();
    expect(read.full.rendered).toContain("## Intents already under this goal");
    // Every intent, one line each; every observation and question still listed.
    expect(read.short.rendered).toContain(
      "## Intents (40)\n\nOne line each, open and recent ones first",
    );
    expect(read.short.rendered).not.toContain(
      "## Intents already under this goal",
    );
    for (let i = 0; i < 40; i += 1)
      expect(read.short.rendered).toContain(`- intent-${String(i)} · `);
    expect(read.short.rendered).not.toContain("not listed here");
    expect(read.short.briefing.listed?.observationIds.length).toBe(
      read.full.briefing.index.length,
    );
    expect(read.short.briefing.listed?.questionAddresses.length).toBe(
      read.full.briefing.openQuestions.length,
    );
    expect(read.short.briefing.sizeChars).toBe(read.short.rendered.length);
    expect(read.short.briefing.sizeChars).toBeLessThan(
      read.full.briefing.sizeChars,
    );
    // Over the short form too: fitted as an agent's briefing is, not refused (RV-L1). The
    // observations are cut, counted, and their cut line names the read that lists them.
    const ceiling = read.short.briefing.sizeChars - 1;
    expect(read.fitted.briefing.sizeChars).toBeLessThanOrEqual(ceiling);
    expect(read.fitted.briefing.listed?.observationIds.length).toBeLessThan(
      read.full.briefing.index.length,
    );
    expect(read.fitted.rendered).toContain(
      `more observations are not listed here, so that this task reaches you in one piece: list_observations() lists every one`,
    );
    // What even the fitted form cannot fit is refused, naming the size it measured.
    expect(Result.isFailure(read.refused)).toBe(true);
    if (!Result.isFailure(read.refused)) return;
    expect(read.refused.failure).toMatchObject({
      _tag: "GoalBriefingTooLarge",
      maxChars: 2_000,
    });
  });

  test("the size is the rendered length, and the render does not depend on it", async () => {
    const prepared = await withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(
          store,
          "intent-1",
          "Per-client limiter.",
        );
        yield* store.recordObservation(
          caller,
          multiCaseInput({ operationId: "op-1" }),
        );
        return yield* buildGoalBriefing(GOAL);
      }),
    );

    expect(prepared.briefing.sizeChars).toBe(prepared.rendered.length);
    // Rendering the finished briefing gives the same text the size was measured on, which
    // is only true because `sizeChars` is not printed: see `renderGoalBriefing`.
    expect(renderGoalBriefing(prepared.briefing)).toBe(prepared.rendered);
    // Changing it changes nothing, which is the property: the number cannot move a byte
    // of the text it describes.
    expect(
      renderGoalBriefing({ ...prepared.briefing, sizeChars: 999_999 }),
    ).toBe(prepared.rendered);
  });

  test("the default ceiling is 320000 characters and an ordinary briefing is far under it", async () => {
    expect(DEFAULT_GOAL_BRIEFING_MAX_CHARS).toBe(320_000);
    const prepared = await withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(
          store,
          "intent-1",
          "Per-client limiter.",
        );
        yield* store.recordObservation(
          caller,
          multiCaseInput({ operationId: "op-1" }),
        );
        return yield* buildGoalBriefing(GOAL);
      }),
    );
    expect(prepared.briefing.sizeChars).toBeLessThan(
      DEFAULT_GOAL_BRIEFING_MAX_CHARS,
    );
  });
});

/* ── Running now (goal-loop slice 5a) ─────────────────────────────────────────── */

/* ── The order waiting intents start in (round intentorder) ───────────────────── */

describe("the run order in the goal briefing (round intentorder)", () => {
  const ROUND = "rnd-order";
  const round = {
    _tag: "round" as const,
    callerScope: `${TARGET}/${ROUND}`,
    targetId: TARGET,
    goalId: GOAL,
    roundId: ROUND,
    roundFence: 0,
  };
  const REASON = "Billing decides whether the coupon matters at all.";
  const seeded = (store: Store) =>
    Effect.gen(function* () {
      yield* store.openRound(HOST, {
        goalId: GOAL,
        roundId: ROUND,
        budget: 9,
        harnessInstanceId: null,
        providerId: null,
        modelId: null,
        harnessSessionId: null,
      });
      for (const [intentId, proposed] of [
        ["i-a", false],
        ["i-b", false],
        ["i-p", true],
      ] as const)
        yield* store.addRoundIntent(
          round,
          {
            operationId: `op-${intentId}`,
            goalId: GOAL,
            intentId,
            question: `Does ${intentId} hold?`,
            anchorObservationIds: [],
            addressesDimension: null,
          },
          {
            draftId: null,
            note: null,
            needsApproval: proposed,
            approvalReason: proposed ? "It changes stock." : null,
            workerStages: [],
          },
        );
    });
  const line = (rendered: string, id: string) =>
    rendered
      .split("\n")
      .find((each) => each.startsWith("- [") && each.includes(`] ${id} `)) ??
    "";

  test("waiting intents carry their place, oldest first with no line above them; a saved order is one line with its round, reason and the proposed ones", async () => {
    const { before, after, short, challenger } = await withGoal((store) =>
      Effect.gen(function* () {
        yield* seeded(store);
        const before = yield* buildGoalBriefing(GOAL);
        yield* store.setIntentOrder(round, {
          operationId: "op-order",
          intentIds: ["i-b", "i-p"],
          reason: REASON,
        });
        const after = yield* buildGoalBriefing(GOAL, undefined, {
          challengerOpening: "You are a challenger.",
        });
        const short = yield* buildGoalBriefing(GOAL, after.rendered.length - 1);
        return {
          before,
          after,
          short: short.rendered,
          challenger: after.challengerRendered ?? "",
        };
      }),
    );
    expect(line(before.rendered, "i-a")).toContain("[open, runs_next: 1]");
    expect(line(before.rendered, "i-b")).toContain("[open, runs_next: 2]");
    expect(line(before.rendered, "i-p")).not.toContain("runs_next");
    expect(before.rendered).not.toContain("set the order they start in");

    expect(line(after.rendered, "i-b")).toContain("[open, runs_next: 1]");
    expect(line(after.rendered, "i-a")).toContain("[open, runs_next: 2]");
    expect(line(after.rendered, "i-p")).toContain("[proposed]");
    const said = after.rendered
      .split("\n")
      .filter((each) => each.includes("set the order they start in"));
    expect(said).toEqual([
      `Round 1 set the order they start in: ${REASON} Listed too, and taking its place once approved: i-p.`,
    ]);

    // The short form a long briefing falls back to says the same.
    expect(short).toContain("- i-b · exploration · open, runs_next: 1 · ");
    expect(short).toContain(said[0] ?? "no line");

    // A challenger orders nothing, and is told no order.
    expect(line(challenger, "i-a")).toContain("[open]");
    expect(challenger).not.toContain("runs_next");
    expect(challenger).not.toContain(REASON);
  });

  test("one waiting intent and no order say nothing of an order; a withdrawn one says so with its round and reason", async () => {
    const { rendered } = await withGoal((store) =>
      Effect.gen(function* () {
        yield* seeded(store);
        yield* store.withdrawIntent(round, {
          operationId: "op-withdraw",
          intentId: "i-a",
          reason: "The export answered the coupon question already.",
          attemptIds: [],
        });
        return yield* buildGoalBriefing(GOAL);
      }),
    );
    expect(rendered).not.toContain("runs_next");
    // Listed once, under Closed by planner, and no longer among the waiting ones.
    expect(line(rendered, "i-a")).toBe("");
    expect(rendered).toContain("Withdrawn in round 1 before it started");
    expect(rendered).toContain(
      "The export answered the coupon question already.",
    );
    // No attempt was cited, so none is named.
    expect(rendered).not.toContain("citing attempts");
  });
});

describe("asset links in the goal briefing (goal port G1)", () => {
  test("an observation's block names the assets it tested and used; the untested-endpoints hint lists in-scope endpoints no observation of the goal tested, and shrinks as they are", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        yield* store.addScopeEntry(HOST, {
          effect: "in",
          kind: "host",
          value: "shop.test",
          source: "operator",
        });
        const worker = yield* seedIntent(store, "intent-1", "Coupons?");
        const endpoint = (path: string, method = "POST", host = "shop.test") =>
          store.recordAsset(worker, {
            operationId: `asset-${host}-${path}`,
            kind: "endpoint",
            url: `http://${host}:8080${path}`,
            method,
            note: "from the route table",
          });
        yield* endpoint("/login");
        yield* endpoint("/cart/coupon");
        yield* endpoint("/cart/checkout");
        yield* endpoint("/admin", "GET", "other.test");
        yield* store.recordAsset(worker, {
          operationId: "asset-host",
          kind: "host",
          url: "http://shop.test:8080/",
          method: null,
          note: "the shop",
        });
        yield* store.recordObservation(
          worker,
          multiCaseInput({
            operationId: "op-coupon",
            assets: [
              {
                url: "http://shop.test:8080/cart/coupon",
                method: "POST",
                relation: "tested",
              },
              {
                url: "http://shop.test:8080/login",
                method: "POST",
                relation: "used",
              },
            ],
          }),
        );
        const first = yield* buildGoalBriefing(GOAL);
        yield* store.recordObservation(
          worker,
          multiCaseInput({
            operationId: "op-checkout",
            assets: [
              {
                url: "http://shop.test:8080/cart/checkout",
                method: "POST",
                relation: "tested",
              },
            ],
          }),
        );
        const second = yield* buildGoalBriefing(GOAL);
        yield* store.recordObservation(
          worker,
          multiCaseInput({
            operationId: "op-login",
            assets: [
              {
                url: "http://shop.test:8080/login",
                method: "POST",
                relation: "tested",
              },
            ],
          }),
        );
        const third = yield* buildGoalBriefing(GOAL);
        return { first, second, third };
      }),
    );
    const text = read.first.rendered;
    // The observation's line names its flow; the API structure counts it on the node it
    // tested, and not on the one it only used (thin briefing 2, surface tree ST2).
    expect(text).toContain("[flow: POST /cart/coupon → POST /login]");
    expect(text).toContain("- POST shop.test:8080/cart/coupon · 1 observation");
    // What the goal has nothing on is counted under its parent, not printed (ST2 review 1,
    // L1): /login with its operation under the host, the checkout under /cart, and the
    // whole of the other host under that host.
    expect(text).not.toContain("- POST shop.test:8080/login");
    expect(text).toContain(
      [
        "- other.test:8080 · no observations",
        "- … 2 more nodes under other.test:8080, no observations",
        "- shop.test:8080 · no observations here, 1 below · 1 intent",
        "- shop.test:8080/cart · no observations here, 1 below",
        "- POST shop.test:8080/cart/coupon · 1 observation",
        "- … 2 more nodes under shop.test:8080/cart, no observations",
        "- … 2 more nodes under shop.test:8080, no observations",
      ].join("\n"),
    );
    // Login was only used, checkout never linked: both untested; the out-of-scope admin
    // endpoint and the host asset are not endpoints in scope.
    expect(read.first.briefing.untestedEndpoints?.inScope).toBe(3);
    expect(
      read.first.briefing.untestedEndpoints?.shown.map((each) => each.identity),
    ).toEqual([
      "POST http://shop.test:8080/login",
      "POST http://shop.test:8080/cart/checkout",
    ]);
    expect(text).toContain(
      "## Untested known endpoints (2 of 3 in scope) — a hint",
    );
    // The hint never names an out-of-scope endpoint. The API structure does: it is the
    // target's tree, and the tree does not know scope.
    expect(
      text.slice(text.indexOf("## Untested known endpoints")),
    ).not.toContain("other.test");
    expect(
      read.second.briefing.untestedEndpoints?.shown.map(
        (each) => each.identity,
      ),
    ).toEqual(["POST http://shop.test:8080/login"]);
    expect(read.third.rendered).toContain(
      "None: every known in-scope endpoint has a tested link from this goal.",
    );
    // The hint follows the API structure and comes before the preparation status.
    const at = (needle: string) => read.first.rendered.indexOf(needle);
    expect(at("## API structure")).toBeLessThan(
      at("## Untested known endpoints"),
    );
    expect(at("## Untested known endpoints")).toBeLessThan(
      at("## Preparation status"),
    );
  });
});

describe("the untested-endpoints hint is per goal (goal port G2, G1 review L3)", () => {
  test("another goal's tested link does not take an endpoint off this goal's hint", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        yield* store.addScopeEntry(HOST, {
          effect: "in",
          kind: "host",
          value: "shop.test",
          source: "operator",
        });
        const mine = yield* seedIntent(store, "intent-1", "Coupons?");
        yield* store.recordObservation(
          mine,
          multiCaseInput({
            operationId: "op-mine",
            assets: [
              {
                url: "http://shop.test:8080/cart/coupon",
                method: "POST",
                relation: "tested",
              },
            ],
          }),
        );
        // A second goal of the same target tests the login endpoint.
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: "goal-2",
          goal: "Another objective",
          intentId: "intent-other",
          question: "Login?",
          attemptId: "attempt-other",
          workerId: "worker-1",
          harnessInstanceId: "claude-code",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          modelOptions: null,
          harnessSessionId: "ses_attempt-other",
        });
        yield* store.recordObservation(
          callerFor("intent-other", "attempt-other"),
          multiCaseInput({
            operationId: "op-other",
            assets: [
              {
                url: "http://shop.test:8080/login",
                method: "POST",
                relation: "tested",
              },
            ],
          }),
        );
        return {
          mine: yield* buildGoalBriefing(GOAL),
          other: yield* buildGoalBriefing("goal-2"),
        };
      }),
    );
    expect(read.mine.briefing.untestedEndpoints?.inScope).toBe(2);
    expect(
      read.mine.briefing.untestedEndpoints?.shown.map((each) => each.identity),
    ).toEqual(["POST http://shop.test:8080/login"]);
    expect(
      read.other.briefing.untestedEndpoints?.shown.map((each) => each.identity),
    ).toEqual(["POST http://shop.test:8080/cart/coupon"]);
  });
});

describe("the untested-endpoints hint is bounded (goal port G1)", () => {
  test("it names the oldest fifteen and counts the rest", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        yield* store.addScopeEntry(HOST, {
          effect: "in",
          kind: "host",
          value: "shop.test",
          source: "operator",
        });
        const worker = yield* seedIntent(store, "intent-1", "Coverage?");
        // The hint is shown once the goal has an observation (goal port G2).
        yield* store.recordObservation(
          worker,
          multiCaseInput({ operationId: "op-first" }),
        );
        for (let n = 1; n <= 17; n += 1)
          yield* store.recordAsset(worker, {
            operationId: `asset-${String(n)}`,
            kind: "endpoint",
            url: `http://shop.test:8080/api/item-${String(n).padStart(2, "0")}`,
            method: "GET",
            note: "listed",
          });
        return yield* buildGoalBriefing(GOAL);
      }),
    );
    const gap = read.briefing.untestedEndpoints;
    expect(gap?.inScope).toBe(17);
    expect(gap?.shown).toHaveLength(15);
    expect(gap?.more).toBe(2);
    expect(read.rendered).toContain(
      "## Untested known endpoints (17 of 17 in scope) — a hint",
    );
    expect(read.rendered).toContain("- … and 2 more");
    // The hint is bounded, and so is the API structure above it: an endpoint this goal
    // has nothing on is counted there, not printed (ST2 review 1, L1).
    const hint = read.rendered.slice(
      read.rendered.indexOf("## Untested known endpoints"),
    );
    expect(hint).toContain("item-15");
    expect(hint).not.toContain("item-16");
    expect(read.rendered).not.toContain("item-16");
    expect(read.rendered).toMatch(
      /^- … \d+ more nodes under shop\.test:8080, no observations$/mu,
    );
  });
});

describe("Running now", () => {
  test("a running attempt is listed with its worker, tool calls, records, last actions and steers", async () => {
    const rendered = await withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(
          store,
          "intent-run",
          "Does the limiter reset on a new window?",
        );
        yield* store.recordObservation(
          caller,
          multiCaseInput({ operationId: "op-running", outcome: "negative" }),
        );
        const activity = makeWorkerActivity();
        yield* activity.begin({
          attemptId: caller.attemptId,
          targetId: TARGET,
          goalId: GOAL,
          intentId: "intent-run",
          startedAt: Date.now() - 4 * 60_000,
        });
        yield* activity.toolCall(caller.attemptId, "http_request: GET /login");
        yield* activity.toolCall(caller.attemptId, "http_request: POST /login");
        return (yield* buildGoalBriefing(GOAL).pipe(
          Effect.provideService(WorkerActivity, activity),
        )).rendered;
      }),
    );
    expect(rendered).toContain("## Running now (1)");
    expect(rendered).toContain("attempt_id: attempt-intent-run");
    expect(rendered).toContain("Does the limiter reset on a new window?");
    expect(rendered).toContain("claude-code › gpt-5.6-sol");
    expect(rendered).toContain("2 tool call(s)");
    expect(rendered).toContain("- http_request: POST /login");
    expect(rendered).toContain("(negative)");
    expect(rendered).toContain("Steers it already got: none");
    expect(rendered).toContain("stop_attempt(attempt_id, reason, message)");
  });

  test("what a running attempt recorded so far says why an inconclusive one is inconclusive (findings loop F1)", async () => {
    const rendered = await withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(
          store,
          "intent-run",
          "Does the limiter reset on a new window?",
        );
        const unsure = yield* store.recordObservation(
          caller,
          multiCaseInput({
            operationId: "op-unsure",
            outcome: "inconclusive",
            inconclusiveReason: "precondition_unreachable",
          }),
        );
        const sure = yield* store.recordObservation(
          caller,
          multiCaseInput({ operationId: "op-sure", outcome: "negative" }),
        );
        const activity = makeWorkerActivity();
        yield* activity.begin({
          attemptId: caller.attemptId,
          targetId: TARGET,
          goalId: GOAL,
          intentId: "intent-run",
          startedAt: Date.now() - 60_000,
        });
        const built = yield* buildGoalBriefing(GOAL).pipe(
          Effect.provideService(WorkerActivity, activity),
        );
        return { text: built.rendered, unsure, sure };
      }),
    );
    const line =
      rendered.text
        .split("\n")
        .find((each) => each.startsWith("   Recorded so far: ")) ?? "";
    expect(line).toContain(
      `${rendered.unsure.observationId} (inconclusive (precondition unreachable)): `,
    );
    expect(line).toContain(`${rendered.sure.observationId} (negative): `);
  });

  test("an open question says why the inconclusive observation that raised it is inconclusive (findings loop F1)", async () => {
    const built = await withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(store, "intent-q", "Coupons?");
        const unsure = yield* store.recordObservation(
          caller,
          multiCaseInput({
            operationId: "op-raiser",
            outcome: "inconclusive",
            inconclusiveReason: "rate_limited",
            resultLine: "The third redeem answered 429.",
            untestedDimensions: ["Whether a second account is throttled too."],
          }),
        );
        const sure = yield* store.recordObservation(
          caller,
          multiCaseInput({
            operationId: "op-plain-raiser",
            outcome: "negative",
            resultLine: "The profile route answered 200.",
            untestedDimensions: ["The same as an admin."],
          }),
        );
        return {
          text: (yield* buildGoalBriefing(GOAL)).rendered,
          unsure: unsure.observationId,
          sure: sure.observationId,
        };
      }),
    );
    expect(built.text).toContain(
      `  raised by ${built.unsure} · inconclusive (rate-limited) · result: The third redeem answered 429.`,
    );
    expect(built.text).toContain(
      `  raised by ${built.sure} · negative · result: The profile route answered 200.`,
    );
  });

  test("with nothing running the section is left out", async () => {
    const rendered = await withGoal((store) =>
      Effect.gen(function* () {
        yield* seedIntent(store, "intent-x", "Anything?");
        return (yield* buildGoalBriefing(GOAL)).rendered;
      }),
    );
    expect(rendered).not.toContain("## Running now");
  });
});

describe("the butler's inbox and the creative stages' one line (surface tree ST3b-1)", () => {
  const goalAgent = {
    _tag: "goal" as const,
    callerScope: `${TARGET}/goal/${GOAL}`,
    targetId: TARGET,
    goalId: GOAL,
  };

  /** Two intents, one with two workers running, and two notes waiting. */
  const seeded = (options: Parameters<typeof buildGoalBriefing>[2] = {}) =>
    withGoal((store) =>
      Effect.gen(function* () {
        const first = yield* seedIntent(
          store,
          "intent-run",
          "Does the limiter\nreset on a new window?",
        );
        yield* store.recordObservation(
          first,
          multiCaseInput({ operationId: "op-running", outcome: "negative" }),
        );
        yield* seedIntent(store, "intent-idle", "Is the coupon reusable?");
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: GOAL,
          goal: OBJECTIVE,
          intentId: "intent-run",
          question: "Does the limiter\nreset on a new window?",
          attemptId: "attempt-second",
          workerId: "worker-2",
          harnessInstanceId: "claude-code",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          modelOptions: null,
          harnessSessionId: "ses_attempt-second",
        });
        const one = yield* store.sendNote(goalAgent, {
          operationId: "note-1",
          text: "The worker on the limiter is looping: stop it.",
          intentIds: [],
        });
        const two = yield* store.sendNote(goalAgent, {
          operationId: "note-2",
          text: "Look at the coupon flow next.",
          intentIds: [],
        });
        const activity = makeWorkerActivity();
        const now = Date.now();
        yield* activity.begin({
          attemptId: first.attemptId,
          targetId: TARGET,
          goalId: GOAL,
          intentId: "intent-run",
          startedAt: now - 4 * 60_000,
        });
        yield* activity.begin({
          attemptId: "attempt-second",
          targetId: TARGET,
          goalId: GOAL,
          intentId: "intent-run",
          startedAt: now - 9 * 60_000,
        });
        yield* activity.toolCall(first.attemptId, "http_request: GET /login");
        const built = yield* buildGoalBriefing(GOAL, undefined, {
          ...options,
          ...(options.noteIds === undefined
            ? {}
            : { noteIds: new Set([two.noteId]) }),
        }).pipe(Effect.provideService(WorkerActivity, activity));
        return { built, noteIds: [one.noteId, two.noteId] };
      }),
    );

  test("lines: one line per running intent — its attempts, its longest run, its question on one line — and none of the control detail", async () => {
    const { built } = await seeded({ running: "lines" });
    const text = built.rendered;
    const section = text.slice(text.indexOf("## Running now"));
    expect(section.split("\n").slice(0, 5)).toEqual([
      "## Running now (1)",
      "",
      "Workers are testing these intents now, one line an intent: do not plan the same work again. read_attempt(attempt_id) reads one.",
      "",
      // Its attempts in the order Running now lists them: the longest-running first.
      "- intent-run · attempt-second, attempt-intent-run · running 9 min — Does the limiter reset on a new window?",
    ]);
    for (const detail of [
      "tool call(s)",
      "Steers it already got",
      "stop_attempt",
      "steer_attempt",
      "http_request: GET /login",
      "Recorded so far",
    ])
      expect([detail, text.includes(detail)]).toEqual([detail, false]);
    // The same briefing rendered again keeps the form it was built in.
    expect(renderGoalBriefing(built.briefing, { running: "lines" })).toBe(text);
  });

  test("detail stays the default form, and it is what the butler's inbox carries", async () => {
    const { built } = await seeded();
    expect(built.rendered).toContain("## Running now (2)");
    expect(built.rendered).toContain("Steers it already got: none");
    expect(built.rendered).toContain(
      "stop_attempt(attempt_id, reason, message)",
    );

    const inbox = renderButlerInbox(built.briefing);
    expect(inbox.split("\n")[0]).toBe("# Butler inbox");
    expect(inbox).toContain(`Target: ${TARGET}`);
    expect(inbox).toContain(`Goal: ${GOAL}`);
    expect(inbox).toContain(`  ${OBJECTIVE}`);
    expect(inbox).toContain("## Running now (2)");
    expect(inbox).toContain("attempt_id: attempt-intent-run");
    expect(inbox).toContain("attempt_id: attempt-second");
    expect(inbox).toContain("1 tool call(s)");
    expect(inbox).toContain("- http_request: GET /login");
    expect(inbox).toContain("Steers it already got: none");
    expect(inbox).toContain("## Notes from the operator (2)");
    expect(inbox).toContain("The worker on the limiter is looping: stop it.");
    expect(inbox).toContain("Look at the coupon flow next.");
    // It is housekeeping, not the record: no intent list, no observation, no tree.
    for (const absent of [
      "Is the coupon reusable?",
      "## Intents",
      "## Structure",
      "Resolve every note",
    ])
      expect([absent, inbox.includes(absent)]).toEqual([absent, false]);
    expect(butlerHasWork(built.briefing)).toBe(true);
  });

  test("a creative stage briefed after the butler is handed only its round's own notes", async () => {
    const { built, noteIds } = await seeded({
      running: "lines",
      noteIds: new Set(),
    });
    expect(built.briefing.operatorNotes?.map((note) => note.noteId)).toEqual([
      noteIds[1] ?? "",
    ]);
    expect(built.rendered).toContain("## Notes from the operator (1)");
    expect(built.rendered).toContain("Look at the coupon flow next.");
    expect(built.rendered).not.toContain("looping: stop it");
  });

  test("with nothing running and no note the butler has no work, and an inbox says so in words", async () => {
    const quiet = await withGoal((store) =>
      Effect.gen(function* () {
        yield* seedIntent(store, "intent-x", "Anything?");
        return (yield* buildGoalBriefing(GOAL, undefined, {
          running: "lines",
        })).briefing;
      }),
    );
    expect(butlerHasWork(quiet)).toBe(false);
    const inbox = renderButlerInbox(quiet);
    expect(inbox).toContain(
      "## Running now (0)\n\nNo worker of this goal is running.",
    );
    expect(inbox).toContain(
      "## Notes from the operator (0)\n\nNo note is waiting.",
    );

    // One of the two is enough: a note alone, or a worker alone.
    const noteOnly = await withGoal((store) =>
      Effect.gen(function* () {
        yield* seedIntent(store, "intent-x", "Anything?");
        yield* store.sendNote(goalAgent, {
          operationId: "note-only",
          text: "Tidy up.",
          intentIds: [],
        });
        return (yield* buildGoalBriefing(GOAL)).briefing;
      }),
    );
    expect(butlerHasWork(noteOnly)).toBe(true);
    const workerOnly = await withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(store, "intent-x", "Anything?");
        const activity = makeWorkerActivity();
        yield* activity.begin({
          attemptId: caller.attemptId,
          targetId: TARGET,
          goalId: GOAL,
          intentId: "intent-x",
          startedAt: Date.now(),
        });
        return (yield* buildGoalBriefing(GOAL).pipe(
          Effect.provideService(WorkerActivity, activity),
        )).briefing;
      }),
    );
    expect(butlerHasWork(workerOnly)).toBe(true);
  });
});

describe("constraints in the briefing and in the butler's inbox (surface tree ST3b-2)", () => {
  const seeded = () =>
    withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(store, "intent-x", "Anything?");
        yield* store.recordAsset(caller, {
          operationId: "asset-1",
          kind: "endpoint",
          url: "http://shop.test:8080/admin/panel",
          method: "GET",
          note: "found while testing",
        });
        // The stored request the proposal cites (ST3c, L2: a request one of the target's
        // observations stored).
        yield* store.recordObservation(
          caller,
          multiCaseInput({
            operationId: "op-request-1188",
            outcome: "negative",
            requests: [{ caidoId: "1188", kind: "sent" }],
          }),
        );
        const none = (yield* buildGoalBriefing(GOAL)).briefing;
        const rule = yield* store.writeConstraint(TARGET, {
          nodePath: "shop.test:8080/admin",
          kind: "policy",
          rule: "Never send DELETE under /admin.",
          why: null,
        });
        const approvedOnly = yield* buildGoalBriefing(GOAL);
        const proposed = yield* store.proposeConstraint(
          {
            targetId: TARGET,
            callerScope: caller.callerScope,
            intentId: caller.intentId,
            attemptId: caller.attemptId,
            attemptFence: caller.attemptFence,
          },
          {
            operationId: "propose-1",
            kind: "behavioural",
            nodePath: null,
            rule: "Twenty requests a second per session;\na 429 means wait.",
            why: "the 21st request in one second got 429",
            evidence: [{ kind: "request", ref: "1188" }],
          },
        );
        const activity = makeWorkerActivity();
        yield* activity.begin({
          attemptId: caller.attemptId,
          targetId: TARGET,
          goalId: GOAL,
          intentId: "intent-x",
          startedAt: Date.now(),
        });
        const withProposal = yield* buildGoalBriefing(GOAL).pipe(
          Effect.provideService(WorkerActivity, activity),
        );
        return {
          none,
          approvedOnly,
          withProposal,
          rule: rule.id,
          proposed: proposed.id,
        };
      }),
    );

  test("a planner stage sees the approved ones by node, and no section when there is none", async () => {
    const read = await seeded();
    expect(read.none.constraints).toBeUndefined();
    expect(renderGoalBriefing(read.none)).not.toContain("## Constraints");
    expect(butlerHasWork(read.none)).toBe(false);

    const text = read.approvedOnly.rendered;
    const section = text.slice(text.indexOf("## Constraints (1)"));
    expect(section.split("\n").slice(0, 6)).toEqual([
      "## Constraints (1)",
      "",
      "Approved rules about how this target may be tested, each on its node and everything under it. read_constraints(path) lists the ones on one node, above it and below it.",
      "",
      "On shop.test:8080/admin and everything under it:",
      `- [${read.rule} · policy] Never send DELETE under /admin.`,
    ]);
    // An approved rule alone is no work for a butler: it has nothing to judge.
    expect(butlerHasWork(read.approvedOnly.briefing)).toBe(false);
    // A pending proposal is the butler's alone: a planner stage is not shown it.
    expect(read.withProposal.rendered).toContain("## Constraints (1)");
    expect(read.withProposal.rendered).not.toContain(read.proposed);
    expect(read.withProposal.rendered).not.toContain("Twenty requests");
  });

  test("the butler's inbox lists the places with segments to compare, bounded with the read for the rest, and a new one is work for it (round graphids)", async () => {
    const read = await seeded();
    const many = Array.from({ length: 43 }, (_, n) => `ex_${String(n)}`);
    const withPlaces = (unseen: boolean): typeof read.none => ({
      ...read.none,
      mergePlaces: {
        unseen,
        places: [
          { parent: "h:1/x", segments: many, templates: [], newest: 1 },
          {
            parent: "h:1/users",
            segments: ["alice", "me"],
            templates: ["{id}"],
            newest: 1,
          },
          ...Array.from({ length: 41 }, (_, n) => ({
            parent: `h:1/p${String(n)}`,
            segments: ["a", "b"],
            templates: [],
            newest: 1,
          })),
        ],
      },
    });
    expect(butlerHasWork(withPlaces(true))).toBe(true);
    expect(butlerHasWork(withPlaces(false))).toBe(false);
    const inbox = renderButlerInbox(withPlaces(true));
    const lines = inbox
      .slice(inbox.indexOf("## Path segments (43)"))
      .split("\n")
      .filter((line) => line.startsWith("- "));
    expect(lines).toHaveLength(41);
    expect(lines[0]).toContain("- h:1/x/ : ex_0 · ex_1 · ");
    expect(lines[0]).toEndWith(
      ` · ex_39 · … 3 more: read_surface(path: "h:1/x", depth: 1) lists them`,
    );
    expect(lines[1]).toBe(
      "- h:1/users/ : alice · me · already a template: {id}",
    );
    expect(lines[40]).toStartWith("- … 3 more places");
  });

  test("the butler's inbox carries its goal's proposals to judge, every approved one, and what each running worker was given", async () => {
    const read = await seeded();
    expect(butlerHasWork(read.withProposal.briefing)).toBe(true);
    const inbox = renderButlerInbox(read.withProposal.briefing);
    const section = inbox.slice(
      inbox.indexOf("## Constraint proposals"),
      inbox.indexOf("\n\n## Path segments"),
    );
    expect(inbox).toEndWith("No place of the tree has segments to compare.");
    expect(section.split("\n")).toEqual([
      "## Constraint proposals (1)",
      "",
      "judge_constraint(constraint_id, decision, remark) decides one: approve, to_operator or duplicate.",
      "",
      `1. constraint_id: ${read.proposed} · behavioural · on the whole target`,
      // The worker's text is cut to one line: it opens no heading of its own.
      "   Rule: Twenty requests a second per session; a 429 means wait.",
      "   Why: the 21st request in one second got 429",
      "   Evidence: request 1188",
      "   Proposed by: attempt attempt-intent-x (intent intent-x)",
      "",
      "## Approved constraints (1)",
      "",
      "On shop.test:8080/admin and everything under it:",
      `- [${read.rule} · policy] Never send DELETE under /admin.`,
      "",
      "## What each running worker was given",
      "",
      // Its intent names no node under /admin, so the rule was not given to it.
      "- attempt-intent-x (intent intent-x): none",
    ]);

    // With nothing proposed and nothing approved the inbox says so in words.
    const quiet = renderButlerInbox(read.none);
    expect(quiet).toContain(
      "## Constraint proposals (0)\n\nNo proposal is waiting.",
    );
    expect(quiet).toContain(
      "## Approved constraints (0)\n\nNo constraint is approved.",
    );
    expect(quiet).not.toContain("## What each running worker was given");
  });

  test("a running worker's line names the constraints that reach its intent, by id: what the butler compares its calls with", async () => {
    const read = await withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(store, "intent-x", "Anything?");
        yield* store.recordAsset(caller, {
          operationId: "asset-1",
          kind: "endpoint",
          url: "http://shop.test:8080/admin/panel",
          method: "GET",
          note: "found while testing",
        });
        // One that reaches every intent of the target, and one on a node this intent
        // does not name.
        const everywhere = yield* store.writeConstraint(TARGET, {
          nodePath: null,
          kind: "behavioural",
          rule: "One login a minute per account.",
          why: null,
        });
        const elsewhere = yield* store.writeConstraint(TARGET, {
          nodePath: "shop.test:8080/admin",
          kind: "policy",
          rule: "Never send DELETE under /admin.",
          why: null,
        });
        const activity = makeWorkerActivity();
        yield* activity.begin({
          attemptId: caller.attemptId,
          targetId: TARGET,
          goalId: GOAL,
          intentId: "intent-x",
          startedAt: Date.now(),
        });
        const built = yield* buildGoalBriefing(GOAL).pipe(
          Effect.provideService(WorkerActivity, activity),
        );
        return {
          inbox: renderButlerInbox(built.briefing),
          everywhere: everywhere.id,
          elsewhere: elsewhere.id,
        };
      }),
    );
    const given = read.inbox.slice(
      read.inbox.indexOf("## What each running worker was given"),
    );
    expect(given.split("\n").slice(0, 3)).toEqual([
      "## What each running worker was given",
      "",
      `- attempt-intent-x (intent intent-x): ${read.everywhere}`,
    ]);
    expect(given).not.toContain(read.elsewhere);
  });
});
