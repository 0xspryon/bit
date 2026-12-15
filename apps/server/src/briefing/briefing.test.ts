/**
 * Tests the deterministic briefing against real stored rows.
 *
 * A briefing is the only thing a fresh session gets, so the properties that matter are
 * about what it must not quietly lose: an unknown intent must be a named failure rather
 * than an empty briefing, and truncation must be disclosed rather than silent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { OpenQuestion, RecordObservationInput } from "@bit/contracts";
import { Effect } from "effect";

import {
  RUNNING_ATTEMPT_ID,
  SUMMARY_CONDITIONS,
  SUMMARY_OBSERVATION_ID,
  multiCaseInput,
  writeSummaryFormatDatabase,
} from "../persistence/fixtures";
import { ObservationStore, type AttemptCaller } from "../persistence/store";
import {
  BriefingError,
  PREPARATION_HEADING,
  buildBriefing,
  raisedDimensionLines,
  renderBriefing,
  renderOpenQuestions,
  stablePrefixOf,
} from "./briefing";

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-briefing-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const CALLER: AttemptCaller = {
  _tag: "attempt",
  callerScope: "target-1/attempt-1",
  targetId: "target-1",
  intentId: "intent-1",
  attemptId: "attempt-1",
  harnessSessionId: "ses_abc",
  workerId: "worker-1",
  attemptFence: 0,
};

const input = multiCaseInput;

const withSeeded = <A, E>(
  use: (
    store: ObservationStore["Service"],
  ) => Effect.Effect<A, E, ObservationStore>,
  writes: readonly RecordObservationInput[] = [input()],
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        yield* store.seedAttempt({
          targetId: "target-1",
          goalId: "goal-1",
          goal: "Determine whether authentication rate limits can be bypassed.",
          intentId: "intent-1",
          question: "Probe the per-client limiter on POST /login.",
          attemptId: "attempt-1",
          workerId: "worker-1",
          harnessInstanceId: "claude-code",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          modelOptions: null,
          harnessSessionId: "ses_abc",
        });
        for (const write of writes) {
          yield* store.recordObservation(CALLER, write);
        }
        return yield* use(store);
      }).pipe(Effect.provide(ObservationStore.layer(newDatabasePath()))),
    ),
  );

describe("buildBriefing", () => {
  test("renders stored observations with their cases and bounds intact", async () => {
    const rendered = await withSeeded(() =>
      Effect.map(buildBriefing("intent-1"), renderBriefing),
    );

    expect(rendered).toContain("Probe the per-client limiter");
    expect(rendered).toContain("relative to the tested claim only");
    // Interpretation must stay labelled as the worker's, not as fact.
    expect(rendered).toContain("worker interpretation (not established fact)");
    expect(rendered).toContain("per-account limit was never approached");
  });

  test("every case's actors, ownership facts and ordered actions reach the page", async () => {
    // This is the whole point of the multi-case shape: a fresh session has to be able
    // to see which identity got which response, not a single flattened sentence.
    const rendered = await withSeeded(() =>
      Effect.map(buildBriefing("intent-1"), renderBriefing),
    );

    expect(rendered).toContain("cases (2)");
    expect(rendered).toContain("case case-saturate:");
    expect(rendered).toContain("case case-rotate:");
    // Actor, endpoint, method, count and response stay associated, in order.
    expect(rendered).toContain(
      "1. [fixed] POST http://127.0.0.1:9/login (11 requests)",
    );
    expect(rendered).toContain(
      "1. [rotated] POST http://127.0.0.1:9/login (1 request)",
    );
    expect(rendered).toContain("2. [anonymous-probe] POST");
    expect(rendered).toContain("429 rate_limited");
    // Null account and role are rendered as the facts they are, not as blanks.
    expect(rendered).toContain("account=none (unauthenticated)");
    expect(rendered).toContain("role=unknown/not applicable");
    expect(rendered).toContain("alice --owns--> session-fixed-a");
    // Per-case bounds and limitations survive alongside the overall ones.
    expect(rendered).toContain("test bounds: 11 requests, one identity");
    expect(rendered).toContain("case limitations: Single short window");
    // Concurrency is stated rather than implied by the list order.
    expect(rendered).toContain("concurrently");
  });

  test("an unknown intent is a tagged BriefingError, not an empty briefing", async () => {
    // `Effect<Briefing, Error>` used to erase this into the same channel as a SQLite
    // failure, which left a caller nothing to branch on.
    const failure = await withSeeded(() =>
      Effect.result(buildBriefing("intent-does-not-exist")),
    );

    expect(failure._tag).toBe("Failure");
    if (failure._tag === "Failure") {
      expect(failure.failure).toBeInstanceOf(BriefingError);
      expect(failure.failure._tag).toBe("BriefingError");
      if (failure.failure._tag === "BriefingError") {
        expect(failure.failure.reason).toBe("unknown_intent");
        expect(failure.failure.intentId).toBe("intent-does-not-exist");
      }
    }
  });

  test("truncation is disclosed by ID rather than silently dropping evidence", async () => {
    const writes = [0, 1, 2].map((index) =>
      input({ operationId: `op-${index}`, testedClaim: `claim ${index}` }),
    );
    const briefing = await withSeeded(
      () => buildBriefing("intent-1", 2),
      writes,
    );

    expect(briefing.truncated).toBe(true);
    expect(briefing.observations).toHaveLength(2);
    expect(briefing.omittedObservationIds).toHaveLength(1);
    // Selection keeps the most recent, because a later observation qualifies an earlier
    // one; the kept ones are then listed oldest first.
    expect(briefing.observations.map((item) => item.sequence)).toEqual([2, 3]);
    expect(briefing.omittedObservationIds).toEqual(["obs_000001_attempt-1"]);
    expect(renderBriefing(briefing)).toContain(
      "Their absence above does not mean the graph lacks them",
    );
  });

  test("every recorded dimension is its own addressable question, including repeated wording", async () => {
    // Deliberately not deduplicated by text. Two observations that recorded the same
    // sentence recorded two separate questions, and collapsing them would be the fuzzy
    // matching addresses exist to avoid — it would also mean addressing one silently
    // closed the other.
    const briefing = await withSeeded(
      () => buildBriefing("intent-1"),
      [
        input({ operationId: "a", untestedDimensions: ["x", "y"] }),
        input({ operationId: "b", untestedDimensions: ["y", "z"] }),
      ],
    );

    expect(
      briefing.openQuestions.map((question) => [
        question.address,
        question.dimension,
        question.status,
      ]),
    ).toEqual([
      // Newest raising observation first, then recorded position.
      ["obs_000002_attempt-1#u0", "y", "uninvestigated"],
      ["obs_000002_attempt-1#u1", "z", "uninvestigated"],
      ["obs_000001_attempt-1#u0", "x", "uninvestigated"],
      ["obs_000001_attempt-1#u1", "y", "uninvestigated"],
    ]);
    expect(
      briefing.openQuestions.every(
        (question) => question.addressedBy.length === 0,
      ),
    ).toBe(true);
  });

  test("a later observation that cites an address moves that question, and only that one", async () => {
    const briefing = await withSeeded(
      (store) =>
        Effect.gen(function* () {
          // The first write is already in place from `withSeeded`'s own list.
          yield* store.recordObservation(
            CALLER,
            input({
              operationId: "follow-up",
              outcome: "negative",
              testedClaim: "The per-account limit refuses at 100.",
              untestedDimensions: [],
              addressesDimensions: ["obs_000001_attempt-1#u1"],
            }),
          );
          return yield* buildBriefing("intent-1");
        }),
      [input({ operationId: "raiser", untestedDimensions: ["x", "y"] })],
    );

    const addressed = briefing.openQuestions.find(
      (question) => question.address === "obs_000001_attempt-1#u1",
    );
    const untouched = briefing.openQuestions.find(
      (question) => question.address === "obs_000001_attempt-1#u0",
    );

    // A negative outcome is still evidence relative to its own claim.
    expect(addressed?.status).toBe("addressedWithEvidence");
    expect(addressed?.addressedBy.map((item) => item.observationId)).toEqual([
      "obs_000002_attempt-1",
    ]);
    expect(addressed?.addressedBy[0]?.outcome).toBe("negative");
    // The sibling dimension of the same observation is not swept along with it.
    expect(untouched?.status).toBe("uninvestigated");
    expect(untouched?.addressedBy).toHaveLength(0);
  });

  test("an inconclusive follow-up is addressed but still undecided", async () => {
    const briefing = await withSeeded(
      (store) =>
        Effect.gen(function* () {
          yield* store.recordObservation(
            CALLER,
            input({
              operationId: "inconclusive-follow-up",
              outcome: "inconclusive",
              untestedDimensions: [],
              addressesDimensions: ["obs_000001_attempt-1#u0"],
            }),
          );
          return yield* buildBriefing("intent-1");
        }),
      [input({ operationId: "raiser", untestedDimensions: ["x"] })],
    );

    const question = briefing.openQuestions.find(
      (item) => item.address === "obs_000001_attempt-1#u0",
    );
    // Work happened and decided nothing. That is not progress on the claim, and it is
    // not the same state as untouched.
    expect(question?.status).toBe("addressedInconclusive");
    expect(question?.addressedBy).toHaveLength(1);

    const rendered = renderBriefing(briefing);
    expect(rendered).toContain("Addressed, still undecided");
    expect(rendered).toContain("Nothing in this system closes a question");
  });

  test("a question raised by a truncated observation is still listed, and labelled as omitted", async () => {
    // Truncating the body must not drop the question: the briefing would otherwise
    // forget an open dimension purely because the briefing was full.
    const briefing = await withSeeded(
      () => buildBriefing("intent-1", 1),
      [
        input({ operationId: "old", untestedDimensions: ["from the old one"] }),
        input({ operationId: "new", untestedDimensions: ["from the new one"] }),
      ],
    );

    expect(briefing.truncated).toBe(true);
    expect(briefing.observations).toHaveLength(1);
    const fromOmitted = briefing.openQuestions.find(
      (question) => question.dimension === "from the old one",
    );
    expect(fromOmitted).toBeDefined();
    expect(fromOmitted?.raisedBy.includedInBriefing).toBe(false);
    expect(renderBriefing(briefing)).toContain(
      "it is omitted from this briefing, not absent from the graph",
    );
  });

  test("the rendered briefing prints the address a worker has to cite", async () => {
    const rendered = await withSeeded(
      () => Effect.map(buildBriefing("intent-1"), renderBriefing),
      [
        input({
          operationId: "a",
          untestedDimensions: ["the per-account limit"],
        }),
      ],
    );

    expect(rendered).toContain(
      "[obs_000001_attempt-1#u0] the per-account limit",
    );
    expect(rendered).toContain("addresses_dimensions");
    expect(rendered).toContain("Uninvestigated (1)");
  });

  test("an observation's own block names none of its dimensions, so retiring one cannot rewrite it", async () => {
    // The precondition for disposing of a question at all (§17). A dimension's text is
    // immutable, but its *visibility* is not: addressing or retiring one changes whether
    // it is shown. Printed inside an observation's block, that would rewrite a block
    // earlier briefings already emitted — so every dimension is rendered once, in the
    // volatile tail, and the stable prefix must be able to say nothing about it.
    const rendered = await withSeeded(
      () => Effect.map(buildBriefing("intent-1"), renderBriefing),
      [
        input({
          operationId: "a",
          untestedDimensions: ["the per-account limit", "IPv6 /64 rotation"],
        }),
      ],
    );

    const stable = stablePrefixOf(rendered);
    expect(stable).toContain("### obs_000001_attempt-1");
    for (const address of [
      "obs_000001_attempt-1#u0",
      "obs_000001_attempt-1#u1",
    ]) {
      expect(stable).not.toContain(address);
      expect(rendered).toContain(address);
    }
    // Not an accident of truncation: the evidence's own caveats stay in the block.
    expect(stable).toContain("- limitations:");
  });

  test("a briefing with one more observation extends the previous one byte for byte", async () => {
    // The property the layout exists for: everything above the preparation heading is
    // the intent plus the observations recorded under it, oldest first, so a later
    // briefing starts with the earlier one. A count or a sequence number above that
    // heading would break this, which is why the assertion is on bytes and not on
    // whether the same strings are present somewhere.
    const [before, after] = await withSeeded(
      (store) =>
        Effect.gen(function* () {
          const first = yield* Effect.map(
            buildBriefing("intent-1"),
            renderBriefing,
          );
          yield* store.recordObservation(
            CALLER,
            input({
              operationId: "second",
              testedClaim: "The per-account limit refuses at 100.",
            }),
          );
          const second = yield* Effect.map(
            buildBriefing("intent-1"),
            renderBriefing,
          );
          return [first, second] as const;
        }),
      [input({ operationId: "first" })],
    );

    const stable = stablePrefixOf(before);
    expect(stable).toContain("### obs_000001_attempt-1");
    expect(after.startsWith(stable)).toBe(true);
    // Not vacuous: the second briefing really did grow, and the volatile tail really
    // did change rather than being identical by accident.
    expect(stablePrefixOf(after).length).toBeGreaterThan(stable.length);
    expect(stablePrefixOf(after)).toContain("### obs_000002_attempt-1");
    expect(after).toContain("graph sequence 2");
    expect(before).toContain("graph sequence 1");
  });

  test("nothing above the preparation heading depends on how much was recorded", async () => {
    // Stated as its own check because the failure mode is a well-meaning edit: moving a
    // count or the sequence into a heading reads better and silently costs the property
    // above. Everything that restates the record belongs below the line.
    const rendered = await withSeeded(
      () => Effect.map(buildBriefing("intent-1", 1), renderBriefing),
      [
        input({ operationId: "a", untestedDimensions: ["x"] }),
        input({ operationId: "b", untestedDimensions: ["y"] }),
      ],
    );

    const head = stablePrefixOf(rendered);
    expect(head).not.toContain("graph sequence");
    expect(head).not.toContain("Observations above:");
    expect(head).not.toContain("Disclosed omissions");
    expect(head).not.toContain("Open questions");
    // And the tail still carries all of it, so nothing was dropped on the way down.
    const tail = rendered.slice(rendered.indexOf(PREPARATION_HEADING));
    expect(tail).toContain("graph sequence 2");
    expect(tail).toContain(
      "Observations above: 1 of 2 recorded for this intent.",
    );
    expect(tail).toContain("## Disclosed omissions");
    expect(tail).toContain("Open questions carried forward (2)");
  });

  test("the stable part is rewritten once the truncation window slides, and that is said plainly", async () => {
    // The honest limit of the property. With a window of two, a third observation drops
    // the oldest included one, so the stable part no longer starts where it did. A
    // planner round after that point pays for a full prefix again; nothing is lost from
    // the graph, and the omission is disclosed as always.
    const [twoRows, threeRows] = await withSeeded(
      (store) =>
        Effect.gen(function* () {
          const first = yield* Effect.map(
            buildBriefing("intent-1", 2),
            renderBriefing,
          );
          yield* store.recordObservation(
            CALLER,
            input({ operationId: "third" }),
          );
          const second = yield* Effect.map(
            buildBriefing("intent-1", 2),
            renderBriefing,
          );
          return [first, second] as const;
        }),
      [input({ operationId: "first" }), input({ operationId: "second" })],
    );

    expect(threeRows.startsWith(stablePrefixOf(twoRows))).toBe(false);
    expect(stablePrefixOf(twoRows)).toContain("### obs_000001_attempt-1");
    expect(stablePrefixOf(threeRows)).not.toContain("### obs_000001_attempt-1");
    expect(threeRows).toContain("- obs_000001_attempt-1");
    expect(threeRows).toContain(
      "Their absence above does not mean the graph lacks them",
    );
  });

  test("the briefing records the sequence it was prepared at", async () => {
    const briefing = await withSeeded(() => buildBriefing("intent-1"));
    expect(briefing.preparedAtSequence).toBe(1);
    expect(renderBriefing(briefing)).toContain("graph sequence 1");
  });
});

describe("briefings over a summary-format observation", () => {
  const seeded = <A, E>(
    use: (
      store: ObservationStore["Service"],
    ) => Effect.Effect<A, E, ObservationStore>,
  ) => {
    const path = newDatabasePath();
    return writeSummaryFormatDatabase(path).then(() =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const store = yield* ObservationStore;
            return yield* use(store);
          }).pipe(Effect.provide(ObservationStore.layer(path))),
        ),
      ),
    );
  };

  test("a summary observation is rendered, labelled, and not dressed up as cases", async () => {
    const rendered = await seeded(() =>
      Effect.map(buildBriefing("intent-per-client-limiter"), renderBriefing),
    );

    expect(rendered).toContain(SUMMARY_OBSERVATION_ID);
    expect(rendered).toContain("RECORD FORMAT: summary (one prose record");
    // The reader is told why the single prose identity must not be read as one actor.
    expect(rendered).toContain("may cover more than one");
    expect(rendered).toContain("has not been");
    expect(rendered).toContain(SUMMARY_CONDITIONS.clientIdentity);
    expect(rendered).toContain("requests issued (total): 14");
    // No invented structure.
    expect(rendered).not.toContain("cases (");
    expect(rendered).not.toContain("actions, in the order performed");
    // Its claim, outcome and limits are still carried forward in full.
    expect(rendered).toContain("outcome: positive");
    expect(rendered).toContain("Per-account limiting was out of scope.");
  });

  test("both record formats appear side by side, each in its own shape", async () => {
    const rendered = await seeded((store) =>
      Effect.gen(function* () {
        yield* store.recordObservation(
          {
            // The fixture's running attempt: a settled one has no authority.
            _tag: "attempt",
            callerScope: `fixture-local/${RUNNING_ATTEMPT_ID}`,
            targetId: "fixture-local",
            intentId: "intent-per-client-limiter",
            attemptId: RUNNING_ATTEMPT_ID,
            harnessSessionId: "ses_new",
            workerId: "worker-1",
            attemptFence: 0,
          },
          input({ operationId: "op-after-summary" }),
        );
        return yield* Effect.map(
          buildBriefing("intent-per-client-limiter"),
          renderBriefing,
        );
      }),
    );

    expect(rendered).toContain(
      "Observations above: 2 of 2 recorded for this intent.",
    );
    expect(rendered).toContain("RECORD FORMAT: summary");
    expect(rendered).toContain("cases (2)");
    // Oldest first, so the summary-format row the fixture seeded leads and
    // the case-based one recorded afterwards follows it.
    expect(rendered.indexOf("RECORD FORMAT: summary")).toBeLessThan(
      rendered.indexOf("cases (2)"),
    );
  });
});

/**
 * `scheduled`, and the one property that makes it safe to have: it can be left.
 *
 * §17 is explicit that `scheduled` "must not become §22's forever-`uncertain`" — once
 * every attempt on the declaring intent has settled with no addressing observation, the
 * question is open again, carrying the history that somebody tried. All four of these
 * read the state off real rows rather than setting a flag.
 */
describe("a dimension an intent declared it addresses", () => {
  const HOST_CONTEXT = { callerScope: "host/target-1", targetId: "target-1" };

  /**
   * Seeds one raising observation, then a sibling intent declaring its first dimension.
   * `dispatch` decides whether that sibling gets an attempt at all.
   */
  const withDeclaration = <A, E>(
    dispatch: "none" | "running" | "settled",
    use: (
      store: ObservationStore["Service"],
      context: { raiserId: string; address: string },
    ) => Effect.Effect<A, E, ObservationStore>,
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* ObservationStore;
          yield* store.seedAttempt({
            targetId: "target-1",
            goalId: "goal-1",
            goal: "Determine whether authentication rate limits can be bypassed.",
            intentId: "intent-1",
            question: "Probe the per-client limiter on POST /login.",
            attemptId: "attempt-1",
            workerId: "worker-1",
            harnessInstanceId: "claude-code",
            providerId: "openai",
            modelId: "gpt-5.6-sol",
            modelOptions: null,
            harnessSessionId: "ses_abc",
          });
          const raiser = yield* store.recordObservation(
            CALLER,
            input({
              untestedDimensions: [
                "The per-account limit was never approached.",
                "No window rollover was measured.",
              ],
            }),
          );
          const address = `${raiser.observationId}#u0`;
          yield* store.addIntent(HOST_CONTEXT, {
            operationId: "declare",
            goalId: "goal-1",
            intentId: "intent-account-limit",
            question: "Measure the per-account limiter directly.",
            anchorObservationIds: [raiser.observationId],
            addressesDimension: address,
          });
          if (dispatch !== "none") {
            yield* store.seedAttempt({
              targetId: "target-1",
              goalId: "goal-1",
              goal: "Determine whether authentication rate limits can be bypassed.",
              intentId: "intent-account-limit",
              question: "Measure the per-account limiter directly.",
              attemptId: "attempt-account",
              workerId: "worker-1",
              harnessInstanceId: "claude-code",
              providerId: "openai",
              modelId: "gpt-5.6-sol",
              modelOptions: null,
              harnessSessionId: "ses_account",
            });
            if (dispatch === "settled") {
              yield* store.settleAttempt("attempt-account", "succeeded");
            }
          }
          return yield* use(store, {
            raiserId: raiser.observationId,
            address,
          });
        }).pipe(Effect.provide(ObservationStore.layer(newDatabasePath()))),
      ),
    );

  test("is scheduled while the declaring intent has work outstanding", async () => {
    const outcome = await withDeclaration("running", (_store, { address }) =>
      Effect.map(buildBriefing("intent-1"), (briefing) => ({
        briefing,
        question: briefing.openQuestions.find(
          (item) => item.address === address,
        ),
        rendered: renderBriefing(briefing),
      })),
    );

    expect(outcome.question?.status).toBe("scheduled");
    expect(outcome.question?.scheduledBy).toEqual([
      {
        intentId: "intent-account-limit",
        question: "Measure the per-account limiter directly.",
        attemptsOpen: true,
        attemptsTotal: 1,
      },
    ]);
    // The sibling dimension of the same observation is untouched, so a declaration
    // reaches exactly the dimension it named.
    const sibling = outcome.briefing.openQuestions.find(
      (item) => item.address !== outcome.question?.address,
    );
    expect(sibling?.status).toBe("uninvestigated");
    expect(sibling?.scheduledBy).toEqual([]);
    // A planner is told work is out, and under which intent, so it does not open a
    // second intent for the same question.
    expect(outcome.rendered).toContain("### Scheduled (1)");
    expect(outcome.rendered).toContain(
      "work is out under intent intent-account-limit",
    );
  });

  test("is scheduled for a declaring intent nothing has been dispatched for yet", async () => {
    const outcome = await withDeclaration("none", (_store, { address }) =>
      Effect.map(buildBriefing("intent-1"), (briefing) =>
        briefing.openQuestions.find((item) => item.address === address),
      ),
    );
    // Zero attempts is "nothing has started", not "everything finished". Reading it the
    // other way would publish the question as open the moment a planner scheduled it,
    // which is the duplicate round the declaration exists to prevent.
    expect(outcome?.status).toBe("scheduled");
    expect(outcome?.scheduledBy[0]).toEqual({
      intentId: "intent-account-limit",
      question: "Measure the per-account limiter directly.",
      attemptsOpen: true,
      attemptsTotal: 0,
    });
  });

  test("falls back to uninvestigated once every attempt settled with no answer", async () => {
    const outcome = await withDeclaration("settled", (_store, { address }) =>
      Effect.map(buildBriefing("intent-1"), (briefing) => ({
        question: briefing.openQuestions.find(
          (item) => item.address === address,
        ),
        rendered: renderBriefing(briefing),
      })),
    );

    // The property §17 demands: a state that can be entered can be left.
    expect(outcome.question?.status).toBe("uninvestigated");
    // And it carries the history that somebody tried, which is not the same fact as
    // nobody having looked.
    expect(outcome.question?.scheduledBy).toEqual([
      {
        intentId: "intent-account-limit",
        question: "Measure the per-account limiter directly.",
        attemptsOpen: false,
        attemptsTotal: 1,
      },
    ]);
    expect(outcome.rendered).not.toContain("### Scheduled");
    expect(outcome.rendered).toContain(
      "was taken on under intent intent-account-limit",
    );
    expect(outcome.rendered).toContain("all settled with no answer recorded");
  });

  test("an addressing observation wins over the declaration", async () => {
    const outcome = await withDeclaration("running", (store, { address }) =>
      Effect.gen(function* () {
        yield* store.recordObservation(
          {
            ...CALLER,
            _tag: "attempt",
            callerScope: "target-1/attempt-account",
            intentId: "intent-account-limit",
            attemptId: "attempt-account",
          },
          input({
            operationId: "answered",
            outcome: "negative",
            addressesDimensions: [address],
          }),
        );
        const briefing = yield* buildBriefing("intent-1");
        return {
          question: briefing.openQuestions.find(
            (item) => item.address === address,
          ),
          rendered: renderBriefing(briefing),
        };
      }),
    );

    // What was found is more informative than the fact somebody set out to find it —
    // and this is the path §17 opened: an observation under a *different* intent of the
    // same goal closed a question raised by this one.
    expect(outcome.question?.status).toBe("addressedWithEvidence");
    expect(outcome.question?.addressedBy).toHaveLength(1);
    expect(outcome.question?.addressedBy[0]?.outcome).toBe("negative");
    // The addressing observation is not one of this intent's rows, so the briefing says
    // so rather than pretending it is above.
    expect(outcome.question?.addressedBy[0]?.includedInBriefing).toBe(false);
    expect(outcome.rendered).toContain("### Addressed with evidence (1)");
  });

  test("the stable prefix still names no dimension and no status", async () => {
    const outcome = await withDeclaration("running", (_store, { address }) =>
      Effect.map(buildBriefing("intent-1"), (briefing) => ({
        prefix: stablePrefixOf(renderBriefing(briefing)),
        rendered: renderBriefing(briefing),
        address,
      })),
    );
    // §22's property, re-checked now that a fourth status exists: everything that
    // restates the record stays below the heading.
    expect(outcome.prefix).not.toContain(outcome.address);
    expect(outcome.prefix).not.toContain("scheduled");
    expect(outcome.prefix).not.toContain("Scheduled");
    expect(outcome.prefix).not.toContain("intent-account-limit");
    expect(outcome.rendered).toContain(PREPARATION_HEADING);
    expect(outcome.rendered).toContain(outcome.address);
  });
});

describe("the dimensions an observation raised, for read_observation (goal port G2 fix 2, G2 review 2 L3)", () => {
  const reference = (observationId: string, sequence: number) => ({
    observationId,
    sequence,
    outcome: "negative" as const,
    includedInBriefing: false,
  });
  const questions: readonly OpenQuestion[] = [
    {
      address: "obs_000001_a#0",
      dimension: "The per-account limit.",
      raisedBy: reference("obs_000001_a", 1),
      status: "addressedInconclusive",
      addressedBy: [
        { ...reference("obs_000004_b", 4), outcome: "inconclusive" },
      ],
      scheduledBy: [
        {
          intentId: "int-2",
          question: "Does the per-account limit hold?",
          attemptsTotal: 1,
          attemptsOpen: false,
        },
      ],
    },
    {
      address: "obs_000001_a#1",
      dimension: "The same as an admin.",
      raisedBy: reference("obs_000001_a", 1),
      status: "uninvestigated",
      addressedBy: [],
      scheduledBy: [],
    },
    {
      address: "obs_000002_a#0",
      dimension: "Someone else's question.",
      raisedBy: reference("obs_000002_a", 2),
      status: "scheduled",
      addressedBy: [],
      scheduledBy: [],
    },
  ] as unknown as readonly OpenQuestion[];

  test("each with its address, its state in Open questions' words, who addressed it and which intents took it on; only its own", () => {
    expect(raisedDimensionLines("obs_000001_a", questions).join("\n")).toBe(
      [
        "- untested dimensions it raised (2), each as it stands now:",
        "  - [obs_000001_a#0] The per-account limit. — Addressed, still undecided",
        "    addressed by obs_000004_b (sequence 4, outcome inconclusive)",
        "    was taken on under intent int-2 (1 attempt, settled): Does the per-account limit hold?",
        "  - [obs_000001_a#1] The same as an admin. — Uninvestigated",
      ].join("\n"),
    );
  });

  test("one that raised none says so", () => {
    expect(raisedDimensionLines("obs_000003_a", questions)).toEqual([
      "- untested dimensions it raised: none",
    ]);
  });
});

describe("an inconclusive outcome says why on every question line (findings loop F1)", () => {
  const raiser = {
    observationId: "obs_000001_a",
    sequence: 1,
    outcome: "inconclusive" as const,
    inconclusiveReason: "missing_account" as const,
    includedInBriefing: true,
  };
  const addresser = {
    observationId: "obs_000004_b",
    sequence: 4,
    outcome: "inconclusive" as const,
    inconclusiveReason: "rate_limited" as const,
    includedInBriefing: true,
  };
  const questions = [
    {
      address: "obs_000001_a#u0",
      dimension: "The per-account limit.",
      raisedBy: raiser,
      status: "addressedInconclusive",
      addressedBy: [addresser],
      scheduledBy: [],
    },
  ] as unknown as readonly OpenQuestion[];

  test("the raising and the addressing observation, in Open questions and in read_observation's record", () => {
    const rendered = renderOpenQuestions(questions).join("\n");
    expect(rendered).toContain(
      "  raised by obs_000001_a (sequence 1, outcome inconclusive (missing account))",
    );
    expect(rendered).toContain(
      "  addressed by obs_000004_b (sequence 4, outcome inconclusive (rate-limited))",
    );
    expect(raisedDimensionLines("obs_000001_a", questions)).toContain(
      "    addressed by obs_000004_b (sequence 4, outcome inconclusive (rate-limited))",
    );
  });

  test("one addressed with evidence, folded onto a line, names it too; an outcome without a reason prints alone", () => {
    const folded = renderOpenQuestions(
      [
        {
          ...questions[0],
          status: "addressedWithEvidence",
          addressedBy: [
            addresser,
            {
              ...addresser,
              observationId: "obs_000005_b",
              outcome: "negative",
            },
          ].map((each) =>
            each.outcome === "negative"
              ? {
                  observationId: each.observationId,
                  sequence: 5,
                  outcome: each.outcome,
                  includedInBriefing: true,
                }
              : each,
          ),
        },
      ] as unknown as readonly OpenQuestion[],
      { foldAddressedWithEvidence: true },
    ).join("\n");
    expect(folded).toContain(
      "- [obs_000001_a#u0] addressed with evidence by obs_000004_b (inconclusive (rate-limited)), obs_000005_b (negative)",
    );
    // No reason, no suffix: the line reads as it did before reasons existed.
    const plain = renderOpenQuestions([
      {
        ...questions[0],
        raisedBy: {
          observationId: "obs_000001_a",
          sequence: 1,
          outcome: "inconclusive",
          includedInBriefing: true,
        },
        addressedBy: [],
      },
    ] as unknown as readonly OpenQuestion[]).join("\n");
    expect(plain).toContain(
      "  raised by obs_000001_a (sequence 1, outcome inconclusive)",
    );
  });
});

describe("a question about a node says which, and questions about one node stand together (encv)", () => {
  const raiser = (observationId: string, sequence: number) => ({
    observationId,
    sequence,
    outcome: "negative" as const,
    includedInBriefing: true,
  });
  const question = (
    address: string,
    dimension: string,
    sequence: number,
    about?: string,
  ) => ({
    address,
    dimension,
    ...(about === undefined ? {} : { about }),
    raisedBy: raiser(address.split("#")[0] ?? address, sequence),
    status: "uninvestigated",
    addressedBy: [],
    scheduledBy: [],
  });
  const COOKIE = "shop.test:8080 cookie: session";
  const questions = [
    question("obs_1#u0", "Is the session cookie signed?", 1, COOKIE),
    question("obs_2#u0", "Is the cart cached?", 2),
    question(
      "obs_3#u0",
      "Does ref change the cart?",
      3,
      "GET shop.test:8080/cart query: ref",
    ),
    question("obs_4#u0", "Does the cookie hold a user id?", 4, COOKIE),
  ] as unknown as readonly OpenQuestion[];

  test("the about line follows the question, and the second question about the cookie moves up beside the first", () => {
    const rendered = renderOpenQuestions(questions, { explain: false });
    const at = (needle: string) =>
      rendered.findIndex((line) => line.includes(needle));
    expect(rendered[at("Is the session cookie signed?") + 1]).toBe(
      `  about ${COOKIE}`,
    );
    expect(at("Does the cookie hold a user id?")).toBeLessThan(
      at("Is the cart cached?"),
    );
    expect(at("Is the cart cached?")).toBeLessThan(
      at("Does ref change the cart?"),
    );
    // A question about nothing named has no about line.
    expect(rendered[at("Is the cart cached?") + 1]).not.toContain("about");
    expect(raisedDimensionLines("obs_1", questions)).toContain(
      `    about ${COOKIE}`,
    );
  });
});
