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

import { multiCaseInput } from "../persistence/fixtures";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { PREPARATION_HEADING, buildBriefing, stablePrefixOf } from "./briefing";
import { WorkerActivity, makeWorkerActivity } from "../run/workerActivity";
import {
  DEFAULT_GOAL_BRIEFING_MAX_CHARS,
  GoalBriefingError,
  GoalBriefingTooLarge,
  buildGoalBriefing,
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
        yield* store.openGoal(HOST, {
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

    expect(prepared.briefing.observations).toEqual([]);
    expect(prepared.briefing.intents).toEqual([]);
    expect(prepared.briefing.omittedObservationIds).toEqual([]);
    expect(prepared.briefing.truncated).toBe(false);
    // The objective is the goal's own title, printed above anything that moves.
    expect(prepared.rendered).toContain(OBJECTIVE);
    expect(prepared.rendered).toContain(
      "Nothing has been recorded under this goal yet",
    );
    expect(prepared.rendered).toContain("no intents");
    expect(prepared.rendered).toContain("- none created yet");
    expect(prepared.rendered).toContain("- none recorded");
  });

  test("a goal whose intents have recorded nothing lists them and says there is no evidence", async () => {
    const prepared = await withGoal((store) =>
      Effect.gen(function* () {
        yield* seedIntent(store, "intent-1", "Probe the per-client limiter.");
        yield* seedIntent(store, "intent-2", "Probe the per-account limiter.");
        return yield* buildGoalBriefing(GOAL);
      }),
    );

    expect(prepared.briefing.observations).toEqual([]);
    expect(prepared.briefing.intents.map((entry) => entry.intentId)).toEqual([
      "intent-1",
      "intent-2",
    ]);
    expect(prepared.rendered).toContain("Intents already under this goal (2)");
    expect(prepared.rendered).toContain("Probe the per-account limiter.");
    expect(prepared.rendered).toContain(
      "Nothing has been recorded under this goal yet",
    );
    expect(prepared.rendered).toContain("the intents listed below");
  });

  test("nothing is dropped: every observation of every intent is rendered in full", async () => {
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

    expect(prepared.briefing.observations).toHaveLength(9);
    expect(prepared.briefing.omittedObservationIds).toEqual([]);
    expect(prepared.briefing.truncated).toBe(false);
    // Each one in full, not as an id: the claim and the per-case detail are both there.
    for (const observation of prepared.briefing.observations) {
      expect(prepared.rendered).toContain(observation.observationId);
      expect(prepared.rendered).toContain(observation.testedClaim);
    }
    expect(prepared.rendered).toContain("Observations above: 9. Omitted: 0.");
    expect(prepared.rendered).toContain("Truncated: no.");
    // Every case's interior still reaches the page, through the shared observation body.
    expect(prepared.rendered).toContain("case case-rotate:");
    expect(prepared.rendered).toContain("account=none (unauthenticated)");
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

    const sequences = prepared.briefing.observations.map(
      (observation) => observation.sequence,
    );
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    expect(
      prepared.briefing.observations.map(
        (observation) => observation.provenance.intentId,
      ),
    ).toEqual(["intent-1", "intent-2", "intent-1", "intent-2"]);
    // And the text follows the structure rather than re-sorting it. Read from the stable
    // prefix, so the open-questions groupings below the heading cannot be mistaken for
    // observation blocks.
    const headings = [
      ...stablePrefixOf(prepared.rendered).matchAll(/^### .*$/gm),
    ].map((match) => match[0]);
    expect(headings).toHaveLength(4);
    expect(headings[0]).toContain("under intent intent-1");
    expect(headings[1]).toContain("under intent intent-2");
    expect(headings[2]).toContain("under intent intent-1");
    expect(headings[3]).toContain("under intent intent-2");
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
        const refused = yield* Effect.result(
          buildGoalBriefing(GOAL, full.briefing.sizeChars - 1),
        );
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
      sizeChars: outcome.full.briefing.sizeChars,
      maxChars: outcome.full.briefing.sizeChars - 1,
    });
    // Both figures are in the sentence, not only in the fields.
    expect(failure.message).toContain(String(outcome.full.briefing.sizeChars));
    expect(failure.message).toContain(
      String(outcome.full.briefing.sizeChars - 1),
    );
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

describe("the stable prefix, with no caveat", () => {
  test("every briefing starts with the previous one, from the empty goal onward", async () => {
    const prefixes = await withGoal((store) =>
      Effect.gen(function* () {
        const held: string[] = [];
        const record = Effect.fnUntraced(function* () {
          const prepared = yield* buildGoalBriefing(GOAL);
          held.push(stablePrefixOf(prepared.rendered));
        });

        // The empty goal is step zero on purpose. The intent briefing prints "None
        // recorded yet" above its heading and so breaks the property at exactly this
        // transition; this one reports emptiness in the tail instead.
        yield* record();
        const first = yield* seedIntent(
          store,
          "intent-1",
          "Per-client limiter.",
        );
        yield* record();
        yield* store.recordObservation(
          first,
          multiCaseInput({ operationId: "a" }),
        );
        yield* record();
        // A second intent: it lands in the tail, so it must not disturb the prefix.
        const second = yield* seedIntent(
          store,
          "intent-2",
          "Per-account limiter.",
        );
        yield* record();
        yield* store.recordObservation(
          second,
          multiCaseInput({ operationId: "b" }),
        );
        yield* record();
        // A run claiming an intent moves its status, which is also tail-only.
        yield* store.claimIntent(HOST, "intent-1", "attempt-intent-1");
        yield* record();
        yield* store.recordObservation(
          first,
          multiCaseInput({ operationId: "c" }),
        );
        yield* record();
        return held;
      }),
    );

    expect(prefixes).toHaveLength(7);
    for (let index = 1; index < prefixes.length; index += 1) {
      const previous = prefixes[index - 1] ?? "";
      const current = prefixes[index] ?? "";
      expect(current.startsWith(previous)).toBe(true);
    }
    // Growth is real, not a prefix that holds because nothing changed.
    expect((prefixes.at(-1) ?? "").length).toBeGreaterThan(
      (prefixes[0] ?? "").length,
    );
  });

  test("it still holds past the point where the intent briefing truncates", async () => {
    // The intent briefing's default limit is 100: past it the oldest included observation
    // drops out and its stable part is rewritten from the first block. The goal briefing
    // evicts nothing, so the same database proves both halves at once.
    const outcome = await withGoal((store) =>
      Effect.gen(function* () {
        const caller = yield* seedIntent(
          store,
          "intent-1",
          "Per-client limiter.",
        );
        const before: string[] = [];
        for (let index = 0; index < 101; index += 1) {
          yield* store.recordObservation(
            caller,
            multiCaseInput({ operationId: `op-${String(index)}` }),
          );
          // Sampled rather than taken every step: 101 full briefings is quadratic work
          // for a property that is transitive, and the samples straddle the limit.
          if (index === 0 || index === 50 || index === 99 || index === 100) {
            const prepared = yield* buildGoalBriefing(GOAL);
            before.push(stablePrefixOf(prepared.rendered));
          }
        }
        return {
          prefixes: before,
          goal: yield* buildGoalBriefing(GOAL),
          intent: yield* buildBriefing("intent-1"),
        };
      }),
    );

    // The old mechanism did fire, so "unconditionally" is being claimed against a real
    // truncation and not against a database that never reached the limit.
    expect(outcome.intent.truncated).toBe(true);
    expect(outcome.intent.omittedObservationIds).toHaveLength(1);

    expect(outcome.goal.briefing.observations).toHaveLength(101);
    expect(outcome.goal.briefing.omittedObservationIds).toEqual([]);
    expect(outcome.goal.briefing.truncated).toBe(false);
    for (let index = 1; index < outcome.prefixes.length; index += 1) {
      const previous = outcome.prefixes[index - 1] ?? "";
      const current = outcome.prefixes[index] ?? "";
      expect(current.startsWith(previous)).toBe(true);
    }
    // Everything that counts sits below the heading, which is what makes that true.
    const prefix = stablePrefixOf(outcome.goal.rendered);
    expect(prefix).not.toContain("Observations above:");
    expect(prefix).not.toContain(PREPARATION_HEADING);
    expect(prefix).not.toContain("Intents already under this goal");
  }, 60_000);
});

/* ── Running now (goal-loop slice 5a) ─────────────────────────────────────────── */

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
    expect(text).toMatch(
      /- assets tested: POST http:\/\/shop\.test:8080\/cart\/coupon \[asset_[^\]]+\]/,
    );
    expect(text).toMatch(
      /- assets used \(needed, not tested\): POST http:\/\/shop\.test:8080\/login \[/,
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
    expect(text).toContain("## Untested known endpoints (2 of 3 in scope)");
    expect(text).toContain("A reference, not a to-do");
    expect(text).not.toContain("other.test");
    expect(
      read.second.briefing.untestedEndpoints?.shown.map(
        (each) => each.identity,
      ),
    ).toEqual(["POST http://shop.test:8080/login"]);
    expect(read.third.rendered).toContain(
      "None: every known in-scope endpoint has a tested link from this goal.",
    );
    // The hint sits in the tail: a later briefing still starts with the earlier one.
    expect(
      read.second.rendered.startsWith(stablePrefixOf(read.first.rendered)),
    ).toBe(true);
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
      "## Untested known endpoints (17 of 17 in scope)",
    );
    expect(read.rendered).toContain("- … and 2 more");
    expect(read.rendered).not.toContain("item-16");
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
