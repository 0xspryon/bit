/**
 * The live transcript: what it renders, and what it promises about order.
 *
 * Three groups, and they are testing three genuinely different things:
 *
 * 1. **The projections, as pure functions.** "A recorded observation reads as recorded" and
 *    "a denied action reads as denied" are claims about one function each, and a test that
 *    needed a database and a harness to check them would be a test nobody runs. Every
 *    render kind the day asks for is asserted here by name.
 * 2. **Ordered delivery behind a cursor, against a real SQLite file.** This is the one that
 *    cannot be faked. The events are written by the real store, through the real mutation
 *    boundary, so the sequence under test is the sequence the store assigned inside its own
 *    transaction — and the read is the real `WHERE sequence > ? ORDER BY sequence`. A
 *    scripted reader here would be a test of the script. It also covers the two properties
 *    Day 7 is built on: resuming after a cursor skips nothing committed in between, and
 *    re-reading a range produces ids a client has already seen rather than new ones.
 * 3. **The two channels together**, including the real narration bus, and the attribution
 *    rule that drops a policy decision whose session cannot be placed.
 *
 * `page` and `sweep` are overridden throughout, so paging is exercised at a size a test can
 * write out by hand and a caught-up reader does not cost a real second.
 */
import { seedEveryTargetsTestAgents } from "../agent/testAgents";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  WORKER_MCP_SERVER,
  bitMcpServerName,
  plannerStageServerName,
  claudeCodeToolName,
  piToolName,
  LiveFrame,
  LiveItem as LiveItemSchema,
  type LiveItem,
  type RecordedEvent,
  CONNECTION_WITHDRAWN_HEADLINE,
  PERMISSION_SET_HEADLINE,
} from "@bit/contracts";
import {
  Duration,
  Effect,
  Fiber,
  Layer,
  Queue,
  Schema,
  Stream,
  Struct,
  type Scope,
} from "effect";

import {
  liveTranscript,
  projectEvent,
  projectNarration,
  projectReplay,
  turnEndedFrame,
  type LiveTranscriptInput,
} from "./liveTranscript";
import { RunNarrations, type RunNarration } from "./narration";
import {
  NARRATION_FIELD_MAX,
  NARRATION_TRUNCATED_MARK,
  REPLY_FIELD_MAX,
  truncateNarration,
  truncateReply,
  type MessageEntry,
  type NarrationDetail,
} from "../harness/agentHarness";
import { exitNarration, withExits } from "../harness/processExit";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { AWKWARD_TEXT, multiCaseInput } from "../persistence/fixtures";
import { TargetStores } from "../persistence/targetStores";
import {
  ObservationStore,
  type AttemptCaller,
  type StoredCounts,
} from "../persistence/store";

type Store = ObservationStore["Service"];

/* ── Scratch files ───────────────────────────────────────────────────────────── */

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-live-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const TARGET = "target-1";

const CALLER: AttemptCaller = {
  _tag: "attempt",
  callerScope: `${TARGET}/attempt-1`,
  targetId: TARGET,
  intentId: "intent-1",
  attemptId: "attempt-1",
  harnessSessionId: "ses_abc",
  workerId: "worker-1",
  attemptFence: 0,
};

const seed = (store: Store) =>
  store.seedAttempt({
    targetId: TARGET,
    goalId: "goal-1",
    goal: `Determine whether authentication rate limits can be bypassed. ${AWKWARD_TEXT}`,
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

const assetInput = (id: string) => ({
  operationId: `asset-${id}`,
  kind: "endpoint" as const,
  url: `http://127.0.0.1:41317/${id}`,
  method: "GET",
  note: `discovered as ${id}`,
});

/**
 * Opens one real store in its own scope and runs the body against it.
 *
 * `Effect.scoped` owns the connection, as `persistence/store.test.ts` does it: the file is
 * closed on success, on failure and on interruption.
 */
const withStore = <A, E>(
  path: string,
  use: (store: Store) => Effect.Effect<A, E, never>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(ObservationStore, use).pipe(
        Effect.provide(ObservationStore.layer(path)),
        Effect.orDie,
      ),
    ),
  );

/* ── Doubles for the two activity buses ──────────────────────────────────────── */

/**
 * A narration bus that answers from a list.
 *
 * Finite and deterministic, which is the point: the real bus is a live `PubSub` and a test
 * that published into one would be racing the moment the merge establishes its
 * subscription. The real bus has its own test below — "the real narration bus reaches a
 * watching transcript" — and this is for the assertions about *what* is rendered and about
 * the target filter, neither of which is about timing.
 */
const narrationsFrom = (items: readonly RunNarration[]) =>
  ({
    publish: () => Effect.void,
    subscribe: (filter) =>
      Stream.fromArray(
        items.filter(
          (item) =>
            (filter.targetId === undefined ||
              filter.targetId === item.targetId) &&
            (filter.attemptId === undefined ||
              (item.subject._tag === "attempt" &&
                filter.attemptId === item.subject.attemptId)) &&
            (filter.roundId === undefined ||
              (item.subject._tag === "round" &&
                filter.roundId === item.subject.roundId)),
        ),
      ),
    subscriberCount: Effect.succeed(0),
    activity: () => Effect.succeed(undefined),
    waiting: () => Effect.succeed(undefined),
    waitingOn: () => Effect.succeed([]),
  }) satisfies RunNarrations["Service"];

const NO_NARRATION = narrationsFrom([]);

const narration = (
  detail: NarrationDetail,
  over: Partial<Omit<RunNarration, "entry">> = {},
  at = 1_700_000_000_000,
): RunNarration => ({
  id: 1,
  targetId: TARGET,
  subject: { _tag: "attempt", attemptId: "attempt-1" },
  harnessSessionId: "ses_abc",
  ...over,
  entry: {
    type: "scripted",
    sequence: undefined,
    at,
    outcome: undefined,
    detail,
  },
});

/* ── Driving the stream ──────────────────────────────────────────────────────── */

/**
 * Collects frames until `done` says to stop, or fails rather than hanging.
 *
 * The stream is infinite by construction — a caught-up reader sleeps and reads again — so
 * every test here has to say what it is waiting for. `Effect.timeout` is what turns "the
 * frame never came" into a failed test instead of a suite that stops.
 */
const framesUntil = (
  stream: Stream.Stream<LiveFrame>,
  done: (frames: readonly LiveFrame[]) => boolean,
): Promise<readonly LiveFrame[]> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<LiveFrame>();
        const fiber = yield* Effect.forkScoped(
          Stream.runForEach(stream, (frame) => Queue.offer(queue, frame)),
        );
        const frames: LiveFrame[] = [];
        yield* Effect.timeout(
          Effect.gen(function* () {
            while (!done(frames)) frames.push(yield* Queue.take(queue));
          }),
          "10 seconds",
        ).pipe(Effect.orDie);
        yield* Fiber.interrupt(fiber);
        return frames as readonly LiveFrame[];
      }),
    ),
  );

/** True once a caught-up cursor frame has arrived: the record channel has nothing left. */
const caughtUp = (frames: readonly LiveFrame[]): boolean =>
  frames.some((frame) => frame._tag === "cursor" && frame.caughtUp);

const items = (frames: readonly LiveFrame[]): readonly LiveItem[] =>
  frames.filter((frame): frame is LiveItem => frame._tag === "item");

const records = (frames: readonly LiveFrame[]): readonly LiveItem[] =>
  items(frames).filter((item) => item.origin === "record");

/** The stream over one real store, with the two buses substitutable per test. */
const over = (
  store: Store,
  options: Partial<LiveTranscriptInput> = {},
): Stream.Stream<LiveFrame> =>
  liveTranscript({
    targetId: TARGET,
    events: (after, limit) => Effect.orDie(store.eventsAfter(after, limit)),
    latestSequence: Effect.orDie(store.currentEventSequence),
    narrations: NO_NARRATION,
    sweep: "5 millis",
    heartbeat: "10 seconds",
    ...options,
  });

/* ── 1. The projections ──────────────────────────────────────────────────────── */

const event = (over: Partial<RecordedEvent> = {}): RecordedEvent => ({
  eventId: "evt-1",
  sequence: 7,
  targetId: TARGET,
  kind: "observation.recorded",
  payload: {},
  callerScope: `${TARGET}/attempt-1`,
  intentId: "intent-1",
  attemptId: "attempt-1",
  operation: "record_observation",
  operationId: "op-1",
  subjectId: "obs-1",
  recordedAt: 1_700_000_000_000,
  ...over,
});

describe("projecting the record", () => {
  /**
   * The goal agent's worker records and the call each came from (bug-forge C2 fix 1, M1).
   *
   * A chat pairs a `message_worker` or `request_worker_stop` call with its record by the
   * call's `operation_id`, and by nothing else. So the id is on exactly the two records a
   * call writes — a critical action asked for, a message sent at once — and **not** on the
   * delivery bit writes when the operator approves, which carries the same operation id
   * but was no call's write.
   */
  describe("the goal agent's worker records", () => {
    const GOAL_SCOPE = `${TARGET}/goal/goal_1/session/gs_1`;
    const worker = (
      kind: string,
      payload: Record<string, unknown>,
      operationId: string | null = "msg_op_1",
    ) =>
      projectEvent(
        event({
          kind,
          callerScope: GOAL_SCOPE,
          intentId: null,
          attemptId: null,
          operation: "message_worker",
          operationId,
          subjectId: "int_7",
          payload: { goalId: "goal_1", goalSessionId: "gs_1", ...payload },
        }),
      );

    test("a critical action asked for carries its call's operation id", () => {
      const item = worker("intent.critical_action.requested", {
        actionId: "cra_1",
        kind: "message",
        attemptId: "att_1",
        why: "it changes another cart",
        question: "Is the coupon bound to one cart?",
      });
      expect(item.kind).toBe("intent.chain");
      expect(item.writeId).toBe("msg_op_1");
    });

    test("a message sent at once carries it; a delivery on the operator's approval does not", () => {
      const atOnce = worker("intent.goal_message", {
        attemptId: "att_1",
        messageId: "m1",
        critical: false,
        actionId: null,
      });
      expect(atOnce.writeId).toBe("msg_op_1");
      const approved = worker("intent.goal_message", {
        attemptId: "att_1",
        messageId: "m2",
        critical: true,
        actionId: "cra_1",
      });
      expect(approved.body).toContain("with your approval");
      expect(approved.writeId).toBeUndefined();
    });

    test("a message's line names the session by its label, never its raw id (bug-forge C2 fix 2, N3)", () => {
      const sent = worker("intent.goal_message", {
        attemptId: "att_1",
        messageId: "m2",
        critical: true,
        actionId: "cra_1",
        goalSessionId: "goal_1a2279347a7001eQEEytBCEKnl",
      });
      expect(sent.body).toBe(
        "Messaged a worker from the goal chat, with your approval.",
      );
      expect(sent.body).not.toContain("goal_1a2279347a7001eQEEytBCEKnl");
    });

    test("a settling carries none, and nor does any other step of the history", () => {
      const settled = worker(
        "intent.critical_action.settled",
        {
          actionId: "cra_1",
          kind: "message",
          state: "approved",
          attemptId: "att_1",
        },
        null,
      );
      expect(settled.writeId).toBeUndefined();
      const handoff = worker("intent.handoff", { attemptId: "att_1" });
      expect(handoff.writeId).toBeUndefined();
    });

    test("the record names the intent by its question, and by its id on an event without one", () => {
      expect(
        worker("intent.critical_action.requested", {
          kind: "message",
          question: "Is the coupon bound to one cart?",
        }).headline,
      ).toBe("Is the coupon bound to one cart?");
      expect(
        worker("intent.critical_action.requested", { kind: "message" })
          .headline,
      ).toBe("Intent int_7");
    });
  });

  test("an attempt's own start and settle are attributed to that attempt", () => {
    // Both are host-originated — written before any credential for the attempt exists, or
    // by the sweep that reconciled the row — so the store leaves every caller-authority
    // column null and puts the attempt in `subject_id`. Reading only `attempt_id` showed a
    // run's own beginning and end with no run on them, which is the first thing a reader
    // filtering by attempt would miss. Observed against a live server.
    const started = projectEvent(
      event({
        kind: "attempt.started",
        attemptId: null,
        intentId: null,
        callerScope: null,
        subjectId: "at_live",
        payload: { providerId: "stub", modelId: "scripted/model" },
      }),
    );
    expect(started.attemptId).toBe("at_live");

    // A worker's own mutation does carry caller authority, and that is what is used: the
    // subject there is the observation row, not the attempt.
    const observation = projectEvent(
      event({ attemptId: "attempt-1", subjectId: "obs-1" }),
    );
    expect(observation.attemptId).toBe("attempt-1");
  });

  /**
   * The subject is read for those two kinds **only**, and this is why.
   *
   * A general `attemptId ?? subjectId` fallback looked harmless and was not. `subject_id`
   * is domain identity, so for a host-added intent it holds the *intent* id — and falling
   * back put an intent id into a field every reader takes to be an attempt, where a filter
   * for one run would match an item that has nothing to do with that run.
   */
  test("a host-originated intent has no attempt, and does not borrow its subject", () => {
    const item = projectEvent(
      event({
        kind: "intent.added",
        callerScope: "host",
        attemptId: null,
        intentId: null,
        subjectId: "intent-7",
        payload: { question: "Probe the account limiter." },
      }),
    );
    expect(item.kind).toBe("intent.added");
    expect(item.attemptId).toBeNull();
    expect(item.body).toBe("Probe the account limiter.");
  });

  test("a run order set is an item of its own: how many and why, and a cleared one says what holds then (round intentorder)", () => {
    const item = (intentIds: readonly string[]) =>
      projectEvent(
        event({
          kind: "plan.order.set",
          attemptId: null,
          intentId: null,
          subjectId: "goal-1",
          payload: { intentIds, reason: "The admin route decides the rest." },
        }),
      );
    expect(item(["i-1", "i-2"])).toMatchObject({
      kind: "plan.order.set",
      headline: "Run order set",
      body: "The main agent set which 2 waiting intents start first: The admin route decides the rest.",
      attemptId: null,
    });
    expect(item([])).toMatchObject({
      headline: "Run order cleared",
      body: "The main agent cleared the order: waiting intents start oldest first. The admin route decides the rest.",
    });
  });

  test("a voided result check is an item of its own, never the triager's dismissal '1 of 3' (F5 review 2, N2)", () => {
    const reason =
      "Not checked to its end: the positive observation this result rested on was dismissed by the operator while the result was with the triager (5012 is alice's own export.)";
    const voided = (kind: string, payload: Record<string, unknown>) =>
      projectEvent(
        event({
          kind,
          attemptId: "attempt-1",
          subjectId: "tri_000007_attempt-1",
          payload: {
            triageId: "tri_000007_attempt-1",
            subject: "result",
            testedClaim: "Fact check confirmed: The export is scoped.",
            decidedBy: "operator",
            reason,
            ...payload,
          },
        }),
      );
    const item = voided("observation.triage.voided", {});
    expect(item.kind).toBe("triage.voided");
    expect(item.headline).toBe("Result check voided");
    expect(item.body).toBe(
      `${reason} That is not the triager's verdict on the result, and it counts as none of the worker's 3 dismissals. Nothing was recorded; the attempt carries on.`,
    );
    expect(item.outcome).toBeNull();
    // A row written before the kind existed: a dismissal flagged voided. It read
    // "Triage dismissed · 1 of 3 … the worker may fix its evidence"; it reads the same
    // as the new kind now.
    const older = voided("observation.triage.dismissed", { voided: true });
    expect(older.kind).toBe("triage.voided");
    expect(older.headline).toBe(item.headline);
    expect(older.body).toBe(item.body);
    // The triager's own dismissal is as it was.
    const dismissed = voided("observation.triage.dismissed", { dismissal: 1 });
    expect(dismissed.kind).toBe("triage.dismissed");
    expect(dismissed.headline).toBe("Triage dismissed · 1 of 3");
  });

  test("a goal's first resume reads as its start; a later one as a resume (bug-forge 5)", () => {
    const resumed = (first: boolean | undefined) =>
      projectEvent(
        event({
          kind: "goal.resumed",
          attemptId: null,
          subjectId: "goal-1",
          payload: {
            goalId: "goal-1",
            from: "paused",
            to: "running",
            ...(first === undefined ? {} : { first }),
          },
        }),
      ).headline;
    expect(resumed(true)).toBe("Goal started");
    expect(resumed(false)).toBe("Goal resumed");
    // Logged before the flag existed: a resume.
    expect(resumed(undefined)).toBe("Goal resumed");
  });

  test("each move of a fact is an item of its own kind, in words, with the fact quoted (F2 review 1, L1); what agents saved before register_fact went is still said, as a record of no kind (ST3b-2)", () => {
    const of = (
      kind: string,
      payload: Record<string, unknown>,
      over: Partial<RecordedEvent> = {},
    ) => {
      const item = projectEvent(
        event({
          kind,
          payload: { factId: "fact-1", ...payload },
          subjectId: "fact-1",
          ...over,
        }),
      );
      return [item.kind, item.origin, item.headline, item.body, item.sequence];
    };
    expect(
      of("fact.saved", { role: "worker", body: "A 429 means wait.", why: "w" }),
    ).toEqual([
      "record.other",
      "record",
      "Fact saved for review",
      "A worker saved a fact for the operator's review: “A 429 means wait.”",
      7,
    ]);
    expect(of("fact.saved", { role: "goal", body: "B." })[3]).toContain(
      "The goal agent saved a fact",
    );
    const operator = {
      callerScope: `${TARGET}/operator`,
      attemptId: null,
      intentId: null,
    };
    expect(
      [
        of("fact.written", { body: "B.", revision: 1 }, operator),
        of("fact.approved", { body: "B.", revision: 2 }, operator),
        of("fact.declined", { body: "B.", reason: "A duplicate." }, operator),
        of("fact.edited", { body: "C.", previousBody: "B." }, operator),
        of("fact.retired", { body: "C.", revision: 4 }, operator),
        // Said in a goal chat, saved by its agent (round savepause1).
        of("fact.written", { body: "D.", words: "it's D now" }),
      ].map(([kind, , headline, body]) => [kind, headline, body]),
    ).toEqual([
      ["fact.written", "Fact written", "The operator wrote a fact: “B.”"],
      ["record.other", "Fact approved", "The operator approved a fact: “B.”"],
      [
        "record.other",
        "Fact declined",
        "The operator declined a fact: “B.” Reason: A duplicate.",
      ],
      [
        "fact.edited",
        "Fact edited",
        "The operator edited a fact. It now reads: “C.”",
      ],
      ["fact.retired", "Fact retired", "The operator retired a fact: “C.”"],
      [
        "fact.written",
        "Fact written",
        "The goal agent saved, on the operator's word, a fact on the whole target: “D.” Their words: “it's D now”",
      ],
    ]);
  });

  test("a constraint's moves are records of their own kinds, said in words with the rule quoted and its node named (surface tree ST3b-2)", () => {
    const RULE = "A 429 means wait 10 seconds.";
    const of = (
      kind: string,
      payload: Record<string, unknown>,
      over: Partial<RecordedEvent> = {},
    ) => {
      const item = projectEvent(
        event({
          kind,
          payload: { constraintId: "con-1", rule: RULE, ...payload },
          subjectId: "con-1",
          ...over,
        }),
      );
      return [item.kind, item.headline, item.body];
    };
    const operator = {
      callerScope: `${TARGET}/operator`,
      attemptId: null,
      intentId: null,
    };
    const NODE = "shop.test:8080/api";
    expect([
      of("constraint.proposed", { kind: "behavioural", nodePath: NODE }),
      of("constraint.proposed", { kind: "policy", nodePath: null }),
      of("constraint.judged", { decision: "approve", remark: null }),
      of("constraint.judged", {
        decision: "to_operator",
        remark: "It leaves a path out.",
      }),
      of("constraint.judged", { decision: "duplicate", remark: null }),
      of("constraint.written", { nodePath: NODE }, operator),
      of("constraint.approved", { nodePath: null }, operator),
      of("constraint.rejected", { reason: "In scope." }, operator),
      of("constraint.edited", { nodePath: NODE }, operator),
      of("constraint.moved", { nodePath: null }, operator),
      of("constraint.retired", { nodePath: NODE }, operator),
      of("constraint.deleted", { nodePath: NODE }, operator),
    ]).toEqual([
      [
        "constraint.proposed",
        "Constraint proposed",
        `A worker proposed a behavioural constraint on ${NODE}: “${RULE}” It is given to no agent until it is approved.`,
      ],
      [
        "constraint.proposed",
        "Constraint proposed",
        `A worker proposed a policy constraint on the whole target: “${RULE}” It is given to no agent until it is approved.`,
      ],
      [
        "constraint.judged",
        "Constraint approved by the butler",
        `The butler approved a constraint: “${RULE}” Every agent working where it reaches is given it.`,
      ],
      [
        "constraint.judged",
        "Constraint sent to the operator",
        `The butler sent a proposed constraint to the operator: “${RULE}” Its remark: It leaves a path out.`,
      ],
      [
        "constraint.judged",
        "Constraint sent to the operator",
        `The butler sent a proposed constraint to the operator as a duplicate of an approved one: “${RULE}”`,
      ],
      [
        "constraint.written",
        "Constraint written",
        `The operator wrote a constraint on ${NODE}: “${RULE}”`,
      ],
      [
        "constraint.approved",
        "Constraint approved",
        `The operator approved a constraint on the whole target: “${RULE}”`,
      ],
      [
        "constraint.rejected",
        "Constraint rejected",
        `The operator rejected a proposed constraint: “${RULE}” Reason: In scope.`,
      ],
      [
        "constraint.edited",
        "Constraint edited",
        `The operator edited a constraint on ${NODE}. It now reads: “${RULE}”`,
      ],
      [
        "constraint.moved",
        "Constraint moved",
        `The operator moved a constraint to the whole target: “${RULE}”`,
      ],
      [
        "constraint.retired",
        "Constraint retired",
        `The operator retired a constraint on ${NODE}: “${RULE}” No agent is given it from now on.`,
      ],
      [
        "constraint.deleted",
        "Constraint deleted",
        `The operator deleted a constraint on ${NODE}: “${RULE}”`,
      ],
    ]);
  });

  test("an unknown kind with no caller attempt does not borrow its subject either", () => {
    const item = projectEvent(
      event({
        kind: "finding.promoted",
        attemptId: null,
        subjectId: "finding-3",
      }),
    );
    expect(item.kind).toBe("record.other");
    expect(item.attemptId).toBeNull();
  });

  test("every record item carries the store's own id and sequence", () => {
    const item = projectEvent(event({ eventId: "evt-42", sequence: 42 }));
    // The id is the store's, which is what makes it the same string on a later connection
    // — the whole reason a reconnect can re-read a range invisibly.
    expect(item.id).toBe("record:evt-42");
    expect(item.origin).toBe("record");
    expect(item.sequence).toBe(42);
    expect(item.at).toBe(1_700_000_000_000);
  });

  test("a recorded observation reads as recorded, with its claim and its outcome", () => {
    const item = projectEvent(
      event({
        kind: "observation.recorded",
        payload: {
          observationId: "obs-1",
          outcome: "negative",
          testedClaim: "Rotating X-Client-Id does not evade the limiter.",
          untestedDimensionCount: 0,
        },
      }),
    );
    expect(item.kind).toBe("observation.recorded");
    expect(item.headline).toBe("Observation recorded");
    expect(item.body).toBe("Rotating X-Client-Id does not evade the limiter.");
    // A negative result reads as a negative result and not as a failure: the two are
    // different claims and the day after this one is about keeping them apart.
    expect(item.outcome).toBe("negative");
  });

  test("an observation that left dimensions untested says how many", () => {
    const one = projectEvent(
      event({
        payload: {
          testedClaim: "Only POST /login was probed.",
          untestedDimensionCount: 1,
        },
      }),
    );
    expect(one.body).toBe(
      "Only POST /login was probed. (1 dimension left untested.)",
    );
    const several = projectEvent(
      event({
        payload: {
          testedClaim: "Only POST /login was probed.",
          untestedDimensionCount: 3,
        },
      }),
    );
    expect(several.body).toContain("3 dimensions left untested.");
  });

  test("an inconclusive observation that named a reason says it after its claim; one without reads as before (findings loop F1)", () => {
    const named = projectEvent(
      event({
        kind: "observation.recorded",
        payload: {
          observationId: "obs-2",
          outcome: "inconclusive",
          inconclusiveReason: "rate_limited",
          testedClaim: "A used code is refused.",
          untestedDimensionCount: 2,
        },
      }),
    );
    expect(named.body).toBe(
      "A used code is refused. (Inconclusive: rate-limited.) (2 dimensions left untested.)",
    );
    // The outcome word is unchanged: a transcript pairs a call to its record by it.
    expect(named.outcome).toBe("inconclusive");
    const plain = projectEvent(
      event({
        kind: "observation.recorded",
        payload: {
          observationId: "obs-3",
          outcome: "inconclusive",
          testedClaim: "A used code is refused.",
          untestedDimensionCount: 0,
        },
      }),
    );
    expect(plain.body).toBe("A used code is refused.");
    // A value that is not one of the reasons is not printed.
    expect(
      projectEvent(
        event({
          kind: "observation.recorded",
          payload: {
            outcome: "inconclusive",
            inconclusiveReason: "<b>gave up</b>",
            testedClaim: "Claim.",
            untestedDimensionCount: 0,
          },
        }),
      ).body,
    ).toBe("Claim.");
  });

  test("a started run names the model it is on, and a settled one how it ended", () => {
    const started = projectEvent(
      event({
        kind: "attempt.started",
        payload: {
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          intentId: "intent-1",
        },
      }),
    );
    expect(started.kind).toBe("run.started");
    expect(started.body).toContain("openai/gpt-5.6-sol");
    expect(started.outcome).toBeNull();

    const settled = projectEvent(
      event({
        kind: "attempt.settled",
        payload: { status: "uncertain", settledBy: "recovery" },
      }),
    );
    expect(settled.kind).toBe("run.settled");
    expect(settled.outcome).toBe("uncertain");
    // Who settled it is carried, because a sweep reconciling a row left behind and a
    // supervisor watching its own run mean different things by the same word.
    expect(settled.body).toContain("recovery");
  });

  test("a wind-down a restart finished says only what the restarted server knows (bug-forge B fix 2)", () => {
    const finished = projectEvent(
      event({
        kind: "goal.wound_down",
        attemptId: null,
        intentId: null,
        callerScope: null,
        subjectId: "goal-1",
        payload: { why: "paused", forceStopped: 0, settledBy: "restart" },
      }),
    );
    expect(finished.headline).toBe("Wind-down finished");
    // Review 2, M1: after a lone SIGKILL the old text said "nothing of it runs any more"
    // while two Claude Code CLIs ran on for ten minutes. What it says now is what a
    // restarted server can stand behind: the sessions are not its own, and the startup
    // reaper (which runs before this is written) names any process that would not stop.
    expect(finished.body).not.toContain("nothing of it runs");
    expect(finished.body).toContain(
      "holds none of the goal's worker or planner sessions",
    );
    expect(finished.body).toContain(
      "startup log names any that would not stop",
    );
    expect(finished.goalStatus).toEqual({ goalId: "goal-1", status: "paused" });
  });

  test("a planner round's two records say what they are, with no attempt on them", () => {
    // Both are host-originated like the attempt pair, and the round is the subject — so
    // `attemptId` is null and stays null. A round is not an attempt, and the general
    // subject fallback this projection deliberately does not have is what keeps a round
    // id out of a field every reader takes to be an attempt's.
    const started = projectEvent(
      event({
        kind: "plan.round.started",
        attemptId: null,
        intentId: null,
        callerScope: null,
        subjectId: "rnd_live",
        payload: { roundId: "rnd_live", goalId: "goal-1", budget: 5 },
      }),
    );
    expect(started.kind).toBe("plan.round.started");
    expect(started.attemptId).toBeNull();
    // The round id is in the sentence because the contract has no field for it; see
    // `LIVE_ITEM_KINDS`.
    expect(started.body).toContain("rnd_live");
    expect(started.body).toContain("goal-1");
    expect(started.body).toContain("5 intents");
    expect(started.outcome).toBeNull();

    const settled = projectEvent(
      event({
        kind: "plan.round.settled",
        attemptId: null,
        intentId: null,
        callerScope: null,
        subjectId: "rnd_live",
        payload: {
          roundId: "rnd_live",
          status: "uncertain",
          settledBy: "recovery",
          disposition: null,
        },
      }),
    );
    expect(settled.kind).toBe("plan.round.settled");
    expect(settled.outcome).toBe("uncertain");
    expect(settled.body).toContain("recovery");
    // The absence of a disposition is said rather than left blank: it is the ordinary
    // case for an interrupted or uncertain round, and a reader must not read silence as
    // "the planner concluded nothing was worth doing", which is a disposition of its own.
    expect(settled.body).toContain("recorded no disposition");

    const concluded = projectEvent(
      event({
        kind: "plan.round.settled",
        attemptId: null,
        subjectId: "rnd_live",
        payload: {
          status: "settled",
          settledBy: "supervisor",
          disposition: "actionable",
        },
      }),
    );
    expect(concluded.body).toContain("actionable");
    // Whether the pause took effect is said by `goal.paused` (round savepause1).
    const pausing = projectEvent(
      event({
        kind: "plan.round.settled",
        attemptId: null,
        subjectId: "rnd_live",
        payload: {
          status: "settled",
          settledBy: "supervisor",
          disposition: "goal_paused",
        },
      }),
    );
    expect(pausing.body).toEndWith("It recorded a pause of the goal.");

    // A refused round says who refused and why, and never "stopped" alone (round fallback1).
    const refused = projectEvent(
      event({
        kind: "plan.round.settled",
        attemptId: null,
        subjectId: "rnd_live",
        payload: {
          status: "settled",
          settledBy: "supervisor",
          disposition: null,
          stopped: {
            stage: 3,
            kind: "fallback",
            by: "filter",
            words: "This content was flagged.",
            quote: null,
          },
        },
      }),
    );
    expect(refused.headline).toBe("Planner round: stopped by a safety filter");
    expect(refused.body).toBe(
      "Round rnd_live's fallback main agent was refused: This content was flagged.",
    );
    // And both carry the round itself, which is the planner chat's grouping key. It is the
    // subject on these two because they are host-originated with no caller at all.
    expect(started.roundId).toBe("rnd_live");
    expect(settled.roundId).toBe("rnd_live");
  });

  test("a record a round wrote is attributed to that round from its caller scope", () => {
    // The half that matters and the one nothing else could answer: an `intent.added` the
    // planner committed carries the *intent* as its subject and says nothing about the
    // round in its payload. `events.caller_scope` is the only column that does, and slice 4
    // namespaced a round's scope so this read is unambiguous rather than a guess.
    const planned = projectEvent(
      event({
        kind: "intent.added",
        callerScope: `${TARGET}/round/rnd_live`,
        attemptId: null,
        intentId: "int_planned",
        subjectId: "int_planned",
        payload: { question: "can the limiter be bypassed?" },
      }),
    );
    expect(planned.kind).toBe("intent.added");
    expect(planned.roundId).toBe("rnd_live");
    // Still no attempt: a round is not one, and the field is not borrowed.
    expect(planned.attemptId).toBeNull();
  });

  test("an operator's own intent belongs to no round, and is not filed under one", () => {
    // The whole reason this is read from the caller rather than inferred from the goal: a
    // hand-written intent and a planner's differ in exactly this column, and guessing would
    // put an operator's intent inside whichever round happened to be open.
    const byHand = projectEvent(
      event({
        kind: "intent.added",
        callerScope: `${TARGET}/operator`,
        attemptId: null,
        intentId: "int_hand",
        subjectId: "int_hand",
        payload: { question: "what does the login page set?" },
      }),
    );
    expect(byHand.roundId).toBeNull();

    // And a worker's observation, which has a two-segment attempt scope.
    expect(projectEvent(event({})).roundId).toBeNull();
  });

  test("an asset says whether it was new or already known", () => {
    const made = projectEvent(
      event({
        kind: "asset.recorded",
        payload: {
          kind: "endpoint",
          identity: "GET http://127.0.0.1:41317/a",
          created: true,
        },
      }),
    );
    expect(made.kind).toBe("asset.recorded");
    expect(made.body).toBe("endpoint GET http://127.0.0.1:41317/a");
    expect(made.outcome).toBe("new");
    expect(
      projectEvent(
        event({ kind: "asset.recorded", payload: { created: false } }),
      ).outcome,
    ).toBe("known");
  });

  test("an importer's entry reads as D3's receipt, and is filed under its import", () => {
    const importScope = `${TARGET}/import/imp_01`;
    const entry = (over: Record<string, unknown>) =>
      projectEvent(
        event({
          kind: "scope.entry.added",
          callerScope: importScope,
          intentId: null,
          attemptId: null,
          operation: "add_scope_entry",
          operationId: null,
          subjectId: "scope_1",
          payload: {
            entryId: "scope_1",
            effect: "in",
            kind: "subtree",
            value: "acme.com",
            source: "imported",
            note: null,
            ...over,
          },
        }),
      );
    const made = entry({ created: true });
    expect(made.kind).toBe("scope.entry.added");
    expect(made.importId).toBe("imp_01");
    expect(made.goalId).toBeNull();
    expect(made.roundId).toBeNull();
    expect(made.attemptId).toBeNull();
    expect(made.headline).toBe("acme.com");
    expect(made.body).toBe(
      "entry scope_1 created · in · subtree · acme.com and every subdomain",
    );
    expect(made.outcome).toBe("new");
    // The id its call's result names as `entry_id`, so a chat joins them by content.
    expect(made.writeId).toBe("scope_1");

    // A no-op add has a record too, and it must not read as an addition.
    const again = entry({ created: false });
    expect(again.body).toBe(
      "already in scope as entry scope_1 · in · subtree · acme.com and every subdomain · nothing changed",
    );
    expect(again.outcome).toBe("known");
    expect(again.writeId).toBe("scope_1");

    // An event written before `created` existed was always a real addition.
    expect(entry({}).outcome).toBe("new");
  });

  test("an entry the operator typed is not filed under any import", () => {
    const item = projectEvent(
      event({
        kind: "scope.entry.added",
        callerScope: `${TARGET}/operator`,
        intentId: null,
        attemptId: null,
        payload: {
          entryId: "scope_2",
          effect: "out",
          kind: "host",
          value: "a.test",
        },
      }),
    );
    expect(item.kind).toBe("scope.entry.added");
    expect(item.importId).toBeNull();
  });

  test("an imported asset names its page, and says when the estate already held it", () => {
    const asset = (created: boolean) =>
      projectEvent(
        event({
          kind: "asset.imported",
          callerScope: `${TARGET}/import/imp_02`,
          intentId: null,
          attemptId: null,
          operation: "import_asset",
          operationId: "op-asset-1",
          subjectId: "asset_1",
          payload: {
            assetId: "asset_1",
            kind: "host",
            identity: "app.acme.com",
            created,
            importedAs: "https://app.acme.com",
            sourceUrl: "https://hackerone.test/acme",
          },
        }),
      );
    const made = asset(true);
    expect(made.kind).toBe("asset.imported");
    expect(made.importId).toBe("imp_02");
    expect(made.headline).toBe("app.acme.com");
    expect(made.body).toBe(
      "app.acme.com recorded as a new host asset · read off https://hackerone.test/acme",
    );
    expect(made.outcome).toBe("new");
    // The `operation_id` its call was sent with — not the asset, which two calls can share.
    expect(made.writeId).toBe("op-asset-1");
    const known = asset(false);
    expect(known.body).toContain("already on the estate");
    expect(known.outcome).toBe("known");
  });

  test("an added intent reads as its question", () => {
    const item = projectEvent(
      event({
        kind: "intent.added",
        payload: { question: "Probe the account limiter." },
      }),
    );
    expect(item.kind).toBe("intent.added");
    expect(item.body).toBe("Probe the account limiter.");
    expect("writeId" in item).toBe(false);
  });

  test("a goal being added reads as its objective, with no attempt borrowed from its subject", () => {
    const item = projectEvent(
      event({
        kind: "goal.added",
        callerScope: "host",
        attemptId: null,
        intentId: null,
        subjectId: "goal-7",
        payload: { goalId: "goal-7", name: "", description: "Map the API." },
      }),
    );
    expect(item.kind).toBe("goal.added");
    expect(item.body).toBe("Map the API.");
    // `subject_id` is the goal here, and a goal is not an attempt.
    expect(item.attemptId).toBeNull();
  });

  test("a goal paused, resumed, or its target's defaults saved, reads in words", () => {
    const paused = projectEvent(
      event({ kind: "goal.paused", subjectId: "goal-7", payload: {} }),
    );
    expect(paused.headline).toBe("Goal paused");
    expect(paused.body).toContain("no new planner rounds or attempts start");
    // The stable half a reader keys on (bug-forge A fix 1, M1), not the headline.
    expect(paused.goalStatus).toEqual({ goalId: "goal-7", status: "paused" });
    // Paused by an agent of a round (round savepause1): who, and in its words why.
    const byAgent = projectEvent(
      event({
        kind: "goal.paused",
        subjectId: "goal-7",
        payload: { goalId: "goal-7", by: "main", reason: "The lab expired." },
      }),
    );
    expect(byAgent.body).toContain("The goal was paused by its main agent:");
    expect(byAgent.body).toContain("Its reason: The lab expired.");
    expect(paused.body).toStartWith("The goal was paused: ");
    expect(paused.body).not.toContain("Its reason");
    for (const first of [true, false]) {
      const resumed = projectEvent(
        event({
          kind: "goal.resumed",
          subjectId: "goal-7",
          payload: { goalId: "goal-7", first },
        }),
      );
      expect(resumed.goalStatus).toEqual({
        goalId: "goal-7",
        status: "running",
      });
    }
    const saved = projectEvent(
      event({
        kind: "goal.defaults.saved",
        subjectId: "acme",
        payload: { version: 3 },
      }),
    );
    expect(saved.headline).toBe("Goal defaults saved");
    expect(saved.body).toContain("v3");
    expect(saved.goalStatus).toBeUndefined();
  });

  test("a withdrawal is a plain line with what was taken back and the reason (round contexts3)", () => {
    const item = projectEvent(
      event({
        kind: "connection.withdrawn",
        subjectId: "obs_1",
        payload: {
          observationId: "obs_1",
          reached: "print room",
          reachedId: "ctx_1",
          wayIn: "rel_1",
          reason: "It was cached.",
        },
      }),
    );
    expect(item.kind).toBe("record.other");
    expect(item.headline).toBe(CONNECTION_WITHDRAWN_HEADLINE);
    expect(item.body).toBe(
      "The operator took back what observation obs_1 shows of print room: “It was cached.”. The observation itself stays.",
    );
  });

  test("a set option is one line in words: who, on what, and what holds (round contexts4)", () => {
    const line = (
      callerScope: string,
      service: string | null,
      option: string | null,
    ) => {
      const item = projectEvent(
        event({
          kind: "permission.set",
          subjectId: "ctx_1",
          callerScope,
          payload: { service, serviceId: "ctx_1", option },
        }),
      );
      return [item.kind, item.headline, item.body];
    };
    expect(line("t/operator", "print room", "read_only")).toEqual([
      "record.other",
      PERMISSION_SET_HEADLINE,
      "The operator set what agents may do with print room: Read only.",
    ]);
    expect(line("t/operator", "print room", "full_access")[2]).toEndWith(
      "with print room: Full access.",
    );
    expect(line("t/operator", "print room", null)[2]).toEndWith(
      "with print room: it follows the target again.",
    );
    expect(line("t/goal/goal-1/gas-1", null, "excluded")[2]).toBe(
      "The goal agent, on the operator's word, set what agents may do with what they reach through in-scope hosts: Excluded.",
    );
  });

  test("YOLO mode: the switch names its goal for the page, and what an agent decided says for whom (round yolo1)", () => {
    const at = (
      kind: string,
      payload: unknown = {},
      callerScope = "t/operator",
    ) => projectEvent(event({ kind, subjectId: "g-1", callerScope, payload }));
    expect(at("goal.yolo_on", { by: "switch" })).toMatchObject({
      kind: "record.other",
      headline: "YOLO mode turned on",
      goalYolo: { goalId: "g-1", on: true },
    });
    expect(at("goal.yolo_off")).toMatchObject({
      headline: "YOLO mode turned off",
      goalYolo: { goalId: "g-1", on: false },
    });
    const declined = { from: "proposed", reason: "It changes stock." };
    expect(at("intent.rejected", declined).body).toContain(
      "declined by the operator",
    );
    expect(at("intent.rejected", declined, "t/round/rnd_1").body).toContain(
      "declined by the main agent, for the operator (YOLO mode)",
    );
    const given = { reason: "No verdict twice." };
    expect(at("observation.triage.unchecked", given)).toMatchObject({
      kind: "triage.unchecked",
      headline: "Left unchecked",
    });
    expect(at("observation.triage.unchecked", given).body).toContain(
      "No verdict twice. The positive supports no finding and cannot end the goal until it is checked.",
    );
    expect(at("report.unchecked", given).kind).toBe("report.unchecked");
    // A goal bit paused itself, and one its main agent did.
    const paused = (by: string) =>
      at("goal.paused", { by, reason: "Three rounds." }, "host/t").body;
    expect(paused("bit")).toContain("paused by bit");
    expect(paused("main")).toContain("paused by its main agent");
  });

  test("the operator's merge and split of surface nodes are plain lines in words, with the paths the change named", () => {
    const merged = projectEvent(
      event({
        kind: "surface.merged",
        subjectId: "nod_template",
        payload: {
          nodeId: "nod_template",
          merged: ["shop.test:8080/users/alice", "shop.test:8080/users/bob"],
          into: "shop.test:8080/users/{user}",
        },
      }),
    );
    expect(merged.kind).toBe("record.other");
    expect(merged.headline).toBe("Surface nodes merged");
    expect(merged.body).toBe(
      "The operator merged shop.test:8080/users/alice and shop.test:8080/users/bob into the template shop.test:8080/users/{user}. What is recorded under those segments from now on lands in that template.",
    );
    // A round's butler's says so (round graphids).
    const butler = projectEvent(
      event({
        kind: "surface.merged",
        payload: {
          merged: ["shop.test:8080/users/alice", "shop.test:8080/users/bob"],
          into: "shop.test:8080/users/{id}",
          by: "butler",
        },
      }),
    );
    expect(butler.body).toStartWith(
      "The butler merged shop.test:8080/users/alice and shop.test:8080/users/bob into the template shop.test:8080/users/{id}.",
    );
    // One path: a literal made a template, or a template renamed.
    const renamed = projectEvent(
      event({
        kind: "surface.merged",
        payload: {
          merged: ["shop.test:8080/orders/{id}"],
          into: "shop.test:8080/orders/{order}",
        },
      }),
    );
    expect(renamed.body).toBe(
      "The operator made shop.test:8080/orders/{id} the template shop.test:8080/orders/{order}. What is recorded under it from now on lands in that template.",
    );
    const split = projectEvent(
      event({
        kind: "surface.split",
        payload: {
          template: "shop.test:8080/orders/{id}",
          segments: ["101"],
          into: ["shop.test:8080/orders/101"],
        },
      }),
    );
    expect(split.kind).toBe("record.other");
    expect(split.headline).toBe("Surface template split");
    expect(split.body).toBe(
      "The operator took '101' out of the template shop.test:8080/orders/{id}: shop.test:8080/orders/101 is its own node now, and what is recorded under that segment from now on stays there.",
    );
    const two = projectEvent(
      event({
        kind: "surface.split",
        payload: {
          template: "shop.test:8080/users/{user}",
          segments: ["bob", "alice"],
          into: ["shop.test:8080/users/bob", "shop.test:8080/users/alice"],
        },
      }),
    );
    expect(two.body).toBe(
      "The operator took 'bob', 'alice' out of the template shop.test:8080/users/{user}: shop.test:8080/users/bob, shop.test:8080/users/alice are their own nodes now, and what is recorded under those segments from now on stays there.",
    );
    for (const record of [merged, renamed, split, two])
      expect(record.body).not.toContain("does not render");
  });

  test("a report's moves are records of their own kind under the attempt that submitted it, and carry no words (F6b-2 review 1, M1; review 2, n4)", () => {
    const report = (kind: string, payload: Record<string, unknown>) =>
      projectEvent(
        event({
          kind,
          callerScope: null,
          operation: "report_review",
          operationId: null,
          subjectId: "rpt_12",
          payload: { reportId: "rpt_12", ...payload },
        }),
      );
    const all = [
      report("report.submitted", { claim: "c", citedRequests: ["5010"] }),
      report("report.triaging", {}),
      report("report.reviewing", { reason: "the requests show it" }),
      report("report.accepted", {
        findingId: "F-6",
        decidedBy: "reviewer",
        needsOperator: false,
      }),
      report("report.returned", {
        decidedBy: "reviewer",
        reason: "Only one route is shown.",
      }),
      report("report.dismissed", {
        decidedBy: "triager",
        reason: "req-5011 shows a 403.",
      }),
      report("report.review_failed", {
        stage: "review",
        failure: "3 review runs ended without a verdict",
      }),
      report("report.rerun", { stage: "triage" }),
    ];
    // Each its own kind: a reader can leave them out by kind, and never by headline.
    expect(all.map((item) => item.kind)).toEqual([
      "report.submitted",
      "report.triaging",
      "report.reviewing",
      "report.accepted",
      "report.returned",
      "report.dismissed",
      "report.review_failed",
      "report.rerun",
    ]);
    // No screen draws them: the kind is all they carry, never the fallback card's words.
    for (const item of all) {
      expect(item.attemptId).toBe("attempt-1");
      expect([item.headline, item.body, item.outcome]).toEqual(["", "", null]);
    }
  });

  test("a goal being ended says how, by whom and why, in the status's words", () => {
    const withReason = projectEvent(
      event({
        kind: "goal.ended",
        payload: {
          status: "completed_met",
          endedBy: "planner",
          reason: "Shown twice.",
        },
      }),
    );
    expect(withReason.kind).toBe("goal.ended");
    expect(withReason.outcome).toBe("Completed · Met");
    expect(withReason.body).toBe(
      "The goal was recorded as Completed · Met, by the planner. Shown twice.",
    );
    const ended = projectEvent(
      event({
        kind: "goal.ended",
        payload: { status: "ended", endedBy: "operator", reason: "" },
      }),
    );
    // "Ended by operator" says who already, so the sentence does not say it twice.
    expect(ended.body).toBe("The goal was recorded as Ended by operator.");
    const notMet = projectEvent(
      event({
        kind: "goal.ended",
        payload: {
          status: "completed_not_met",
          endedBy: "planner",
          reason: "",
        },
      }),
    );
    expect(notMet.body).toBe(
      "The goal was recorded as Completed · Not met, by the planner.",
    );
    // A planner's ruled-out close says so (round goaldef): Not met with a stated basis.
    const ruledOut = projectEvent(
      event({
        kind: "goal.ended",
        payload: {
          status: "completed_not_met",
          endedBy: "planner",
          reason: "Every path refused the second use.",
          basis: { kind: "ruled_out", findingIds: [], observationIds: ["o-1"] },
        },
      }),
    );
    expect(ruledOut.outcome).toBe("Not met · ruled out");
    expect(ruledOut.body).toBe(
      "The goal was recorded as Not met · ruled out, by the planner. Every path refused the second use.",
    );
    // An event written before 0004 still reads in today's words.
    const legacy = projectEvent(
      event({
        kind: "goal.ended",
        payload: { status: "met", endedBy: "operator", reason: "" },
      }),
    );
    expect(legacy.body).toBe(
      "The goal was recorded as Completed · Met, by the operator.",
    );
    // An older `abandoned` ending reads as Ended by operator, without naming who twice.
    const abandoned = projectEvent(
      event({
        kind: "goal.ended",
        payload: { status: "abandoned", endedBy: "operator", reason: "" },
      }),
    );
    expect(abandoned.body).toBe("The goal was recorded as Ended by operator.");
    for (const item of [withReason, ended, notMet, legacy, abandoned]) {
      expect(item.body).not.toMatch(
        /completed_met|completed_not_met|ended as ended/,
      );
    }
  });

  test("a side-quest's decline says Side-quest declined; any other proposal's Proposal declined; an open intent's Intent rejected (F8b fix 1, RV-L4)", () => {
    const rejected = (payload: Record<string, unknown>) =>
      projectEvent(
        event({
          kind: "intent.rejected",
          subjectId: "int-9",
          payload: {
            intentId: "int-9",
            question: "Does GET /api/users/bob leak bob's address?",
            reason: "Profiles are another engagement's.",
            ...payload,
          },
        }),
      );
    const sideQuest = rejected({ from: "proposed", sideQuest: true });
    expect(sideQuest.headline).toBe("Side-quest declined");
    expect(sideQuest.body).toContain("was declined by the operator.");
    expect(sideQuest.body).toContain("Profiles are another engagement's.");
    const proposal = rejected({ from: "proposed" });
    expect(proposal.headline).toBe("Proposal declined");
    const open = rejected({ from: "open" });
    expect(open.headline).toBe("Intent rejected");
    expect(open.body).toContain("was rejected by the operator.");
    // A rejection written before F8b names no origin: rejected, as it was.
    expect(rejected({}).headline).toBe("Intent rejected");
  });

  test("an intent being abandoned says so, with the reason and no attempt borrowed from its subject", () => {
    const withReason = projectEvent(
      event({
        kind: "intent.abandoned",
        callerScope: "host",
        attemptId: null,
        intentId: null,
        subjectId: "int-9",
        payload: {
          intentId: "int-9",
          goalId: "goal-7",
          reason: "Out of scope.",
        },
      }),
    );
    expect(withReason.kind).toBe("intent.abandoned");
    // Names the intent it is about, by id (this payload carries no question).
    expect(withReason.body).toBe(
      "The intent int-9 was abandoned. Out of scope.",
    );
    expect(withReason.attemptId).toBeNull();
    const bare = projectEvent(
      event({ kind: "intent.abandoned", payload: { reason: "" } }),
    );
    // Falls back to the subject, which is the intent for this kind.
    expect(bare.body).toBe("The intent obs-1 was abandoned.");
    const named = projectEvent(
      event({
        kind: "intent.abandoned",
        subjectId: "int-9",
        payload: {
          intentId: "int-9",
          question: "Does the limiter reset?",
          reason: "",
        },
      }),
    );
    // The question and the id both: a question can repeat and an id cannot.
    expect(named.body).toBe(
      "The intent \u201cDoes the limiter reset?\u201d (int-9) was abandoned.",
    );
  });

  test("a released claim says what the sweep found, and does not borrow an attempt", () => {
    const never = projectEvent(
      event({
        kind: "intent.released",
        callerScope: null,
        intentId: null,
        attemptId: null,
        subjectId: "int-9",
        payload: {
          intentId: "int-9",
          claimedByAttemptId: "att-3",
          attemptStatus: null,
        },
      }),
    );
    expect(never.kind).toBe("intent.released");
    expect(never.body).toContain("int-9");
    expect(never.body).toContain("att-3, which was never recorded");
    expect(never.body).toContain("It is open again.");
    expect(never.attemptId).toBeNull();
    const settled = projectEvent(
      event({
        kind: "intent.released",
        subjectId: "int-9",
        payload: {
          intentId: "int-9",
          claimedByAttemptId: "att-3",
          attemptStatus: "failed",
        },
      }),
    );
    expect(settled.body).toContain("settled as failed");
  });

  test("an event kind this build has never seen still appears, by name and in place", () => {
    const item = projectEvent(
      event({
        kind: "finding.promoted",
        sequence: 9,
        payload: { whatever: true },
      }),
    );
    // Not dropped. The record channel's sequence is a contiguous claim, and a hole in it is
    // the one thing a consumer reading `WHERE sequence > cursor` cannot tell from a loss.
    expect(item.kind).toBe("record.other");
    expect(item.headline).toBe("finding.promoted");
    expect(item.sequence).toBe(9);
    expect(item.body).toContain("finding.promoted");
  });

  test("a payload missing the fields this build reads produces blanks, not a failure", () => {
    // `event.ts` is explicit that a reader tolerates what it does not declare. A live
    // transcript that stopped at the first event written by a newer server would be the
    // opposite of that.
    const item = projectEvent(event({ payload: null }));
    expect(item.kind).toBe("observation.recorded");
    expect(item.body).toBe("");
    expect(item.outcome).toBeNull();
  });
});

/**
 * {@link projectNarration}, narrowed to the transcript item it produced.
 *
 * Narration no longer projects to one frame type: a `usage` entry becomes a `LiveUsage`
 * frame rather than an item, because it is a measurement about the session and not a turn
 * in it (`live.ts`). Every assertion in the block below is about an item, so the narrowing
 * is stated once here instead of at each field read — and a mapping that started answering
 * with something else would fail loudly rather than silently reading `undefined` fields.
 */
const projectedItem = (entry: RunNarration): LiveItem | undefined => {
  const frame = projectNarration(entry);
  if (frame === undefined) return undefined;
  if (frame._tag !== "item") {
    throw new Error(`expected a transcript item, got a '${frame._tag}' frame`);
  }
  return frame;
};

describe("projecting live activity", () => {
  test("a tool of ours is reduced to its bare name, in Claude Code's form and in Pi's", () => {
    /*
     * The bug this is the regression test for: the planner chat's merge rule is keyed on
     * `create_exploration_intent`, and against a real round it matched nothing — a planner's tools arrive
     * over MCP, so the harness reports the name the server registered plus its own
     * separator. Every write rendered twice, no write state was computed and `unresolved`
     * was unreachable.
     *
     * The reduction is done here, where the registration's own name is derivable from the
     * narration's subject, rather than guessed at in a browser from a separator. The wire
     * form below was read out of a live round's DOM.
     */
    const roundId = "rnd_live";
    // And Pi's form (goal port D1): bit's extension relays each tool as `bit_<tool>`.
    for (const wire of [
      claudeCodeToolName(
        plannerStageServerName("main"),
        "create_exploration_intent",
      ),
      // A round recorded before the name was fixed carries its own id and stage in it.
      claudeCodeToolName(
        bitMcpServerName(`${roundId}-s1`),
        "create_exploration_intent",
      ),
      piToolName("create_exploration_intent"),
    ]) {
      const item = projectedItem(
        narration(
          {
            _tag: "toolCall",
            callId: "toolu_01",
            tool: wire,
            input: '{"question":"can the limiter be bypassed?"}',
          },
          { subject: { _tag: "round", roundId } },
        ),
      );
      // Raw for a reader matching it against the harness's own log…
      expect(item?.tool).toBe(wire);
      // …and reduced for anything matching it in code.
      expect(item?.toolName).toBe("create_exploration_intent");
    }
  });

  test("a harness's own tool is left alone, and another round's prefix is not stripped", () => {
    // Only the prefix *this* application chose is removed. Taking "the segment after the
    // last separator" would also have renamed a harness's own dotted tool, which is a misattribution a reader cannot see.
    const own = projectedItem(
      narration(
        { _tag: "toolCall", callId: "c1", tool: "bash", input: "{}" },
        { subject: { _tag: "round", roundId: "rnd_live" } },
      ),
    );
    expect(own?.toolName).toBe("bash");

    const foreign = projectedItem(
      narration(
        {
          _tag: "toolCall",
          callId: "c2",
          tool: claudeCodeToolName(
            bitMcpServerName("rnd_other"),
            "create_exploration_intent",
          ),
          input: "{}",
        },
        { subject: { _tag: "round", roundId: "rnd_live" } },
      ),
    );
    // Not reachable today — a session is registered with its own round's server only — but
    // the reduction is anchored on this round's name rather than on "any bit- prefix", so a
    // name that is not this round's survives intact rather than being claimed.
    expect(foreign?.toolName).toBe(foreign?.tool);
  });

  test("a worker's tool is reduced under the fixed name and under its own attempt's older one", () => {
    const attemptId = "att_live";
    const nameOf = (tool: string) =>
      projectedItem(
        narration(
          { _tag: "toolCall", callId: "c1", tool, input: "{}" },
          { subject: { _tag: "attempt", attemptId } },
        ),
      )?.toolName;
    for (const wire of [
      claudeCodeToolName(WORKER_MCP_SERVER, "record_observation"),
      // An attempt recorded before the name was fixed carries its own id in it.
      claudeCodeToolName(bitMcpServerName(attemptId), "record_observation"),
      piToolName("record_observation"),
    ]) {
      expect(nameOf(wire)).toBe("record_observation");
    }
    // Not this worker's: another attempt's older name, a planner's, a harness's own tool.
    for (const other of [
      claudeCodeToolName(bitMcpServerName("att_other"), "record_observation"),
      claudeCodeToolName(plannerStageServerName("main"), "record_round"),
      "bash",
    ]) {
      expect(nameOf(other)).toBe(other);
    }
  });

  test("a round's narration carries the round and no attempt, and an attempt's the reverse", () => {
    // Exactly one of the two is ever set, which is what the bus's tagged subject buys: a
    // publisher that cannot name which kind it is cannot publish, so neither field is a
    // slot left unfilled. The planner chat groups on the first of them.
    const fromRound = projectedItem(
      narration(
        { _tag: "reply", text: "two dimensions are untested" },
        { subject: { _tag: "round", roundId: "rnd_live" } },
      ),
    );
    expect(fromRound?.roundId).toBe("rnd_live");
    expect(fromRound?.attemptId).toBeNull();

    const fromAttempt = projectedItem(
      narration({ _tag: "reply", text: "running the probe" }),
    );
    expect(fromAttempt?.attemptId).toBe("attempt-1");
    expect(fromAttempt?.roundId).toBeNull();
  });

  test("an importer's narration carries its import and nothing else, and its tools are reduced", () => {
    // The fourth subject (the importer conversation design, S4). The chat files an entry by
    // this id alone, so none of the other three may be set — a goal or round chat on the
    // same page would otherwise claim the importer's words.
    const importId = "imp_live";
    const reply = projectedItem(
      narration(
        { _tag: "reply", text: "Reading the policy page." },
        { subject: { _tag: "import", importId } },
      ),
    );
    expect(reply?.importId).toBe(importId);
    expect(reply?.attemptId).toBeNull();
    expect(reply?.roundId).toBeNull();
    expect(reply?.goalId).toBeNull();

    // The registration is `bit-<importId>`, so the same reduction applies.
    const call = projectedItem(
      narration(
        {
          _tag: "toolCall",
          callId: "c1",
          tool: claudeCodeToolName(
            bitMcpServerName(importId),
            "add_scope_entry",
          ),
          input: "{}",
        },
        { subject: { _tag: "import", importId } },
      ),
    );
    expect(call?.toolName).toBe("add_scope_entry");
  });

  test("follow-ups B: a process exit is marked, live and replayed alike; one between turns failed no turn", () => {
    const shape = (item: LiveItem | undefined) => [
      item?.kind,
      item?.headline,
      item?.outcome,
      JSON.stringify(item?.processExit ?? null),
    ];
    const during = { at: 1_000, message: "went mid-turn", duringTurn: true };
    const between = { at: 2_000, message: "went between", duringTurn: false };
    const live = [during, between].map((exit) =>
      shape(projectedItem(narration(exitNarration(exit).detail))),
    );
    expect(live).toEqual([
      ["turn.other", "error", "failed", '{"duringTurn":true}'],
      ["turn.other", "error", null, '{"duringTurn":false}'],
    ]);
    const replayed = projectReplay({
      entries: withExits([], [during, between]),
      subject: { _tag: "import", importId: "imp_1" },
      harnessSessionId: "ses_1",
      users: "operator",
      fallbackAt: 0,
    }).items.map(shape);
    expect(replayed).toEqual(live);
    // A harness's own error is unmarked, as before.
    expect(
      shape(
        projectedItem(narration({ _tag: "error", message: "rate limited" })),
      ),
    ).toEqual(["turn.other", "error", "failed", "null"]);
  });

  test("a reply reads as a turn, with no sequence", () => {
    const item = projectedItem(
      narration({ _tag: "reply", text: "I will probe the limiter." }),
    );
    expect(item?.kind).toBe("turn.reply");
    expect(item?.body).toBe("I will probe the limiter.");
    expect(item?.origin).toBe("activity");
    // The whole promise of the activity channel: it claims no position.
    expect(item?.sequence).toBeNull();
    expect(item?.id).toBe("activity:1");
  });

  test("a tool call shows its name and its arguments", () => {
    const item = projectedItem(
      narration({
        _tag: "toolCall",
        callId: "call-1",
        tool: "bash",
        input: '{"command":"curl -s http://127.0.0.1:41317/login"}',
      }),
    );
    expect(item?.kind).toBe("tool.call");
    expect(item?.headline).toBe("bash");
    expect(item?.tool).toBe("bash");
    expect(item?.input).toBe(
      '{"command":"curl -s http://127.0.0.1:41317/login"}',
    );
    expect(item?.output).toBeNull();
  });

  test("a tool result shows its output, and says when the harness called it a failure", () => {
    const ok = projectedItem(
      narration({
        _tag: "toolResult",
        callId: "call-1",
        tool: "bash",
        output: "HTTP/1.1 429 Too Many Requests",
        failed: false,
      }),
    );
    expect(ok?.kind).toBe("tool.result");
    expect(ok?.output).toBe("HTTP/1.1 429 Too Many Requests");
    expect(ok?.outcome).toBe("ok");

    const failed = projectedItem(
      narration({
        _tag: "toolResult",
        callId: "call-1",
        tool: "bash",
        output: "command not found",
        failed: true,
      }),
    );
    expect(failed?.outcome).toBe("failed");
  });

  /**
   * Two calls in flight, answered the other way round.
   *
   * Both harnesses run tools concurrently, so results do not arrive in call order and two
   * calls to the same tool are indistinguishable by name. `callId` is what pairs them —
   * and for Claude Code it is the *only* thing available, because a `tool_result` block
   * carries no tool name at all.
   */
  test("concurrent calls keep their own ids when their results come back reversed", () => {
    const projected = [
      narration(
        { _tag: "toolCall", callId: "c1", tool: "bash", input: '{"url":"a"}' },
        { id: 1 },
      ),
      narration(
        { _tag: "toolCall", callId: "c2", tool: "bash", input: '{"url":"b"}' },
        { id: 2 },
      ),
      narration(
        {
          _tag: "toolResult",
          callId: "c2",
          tool: "bash",
          output: "from b",
          failed: false,
        },
        { id: 3 },
      ),
      narration(
        {
          _tag: "toolResult",
          callId: "c1",
          tool: "bash",
          output: "from a",
          failed: true,
        },
        { id: 4 },
      ),
    ].map((item) => projectedItem(item));

    expect(projected.map((item) => [item?.kind, item?.callId])).toEqual([
      ["tool.call", "c1"],
      ["tool.call", "c2"],
      ["tool.result", "c2"],
      ["tool.result", "c1"],
    ]);
    // Pairing on the id gives the right answer; pairing on `tool` would give whichever call
    // to `bash` came first, which is a command's output attributed to the wrong command.
    const paired = (callId: string) =>
      projected
        .filter((item) => item?.callId === callId)
        .map((item) => item?.output ?? item?.input);
    expect(paired("c1")).toEqual(['{"url":"a"}', "from a"]);
    expect(paired("c2")).toEqual(['{"url":"b"}', "from b"]);
    // And the failure is on the right one of the two.
    expect(projected[3]?.outcome).toBe("failed");
    expect(projected[2]?.outcome).toBe("ok");
  });

  test("nothing but a tool call or its result carries a call id", () => {
    expect(
      projectedItem(narration({ _tag: "reply", text: "hello" }))?.callId,
    ).toBeNull();
    expect(projectEvent(event()).callId).toBeNull();
  });

  test("a call the harness had not named says so rather than borrowing one", () => {
    const item = projectedItem(
      narration({
        _tag: "toolCall",
        callId: "call-1",
        tool: undefined,
        input: "{}",
      }),
    );
    expect(item?.tool).toBeNull();
    expect(item?.headline).toBe("Tool call");
    expect(item?.body).toContain("had not yet named");
    // The name is missing and the pairing is not: an unnamed call is still the call its
    // result answers.
    expect(item?.callId).toBe("call-1");
  });

  test("a result whose call was never named keeps the id that pairs it", () => {
    const item = projectedItem(
      narration({
        _tag: "toolResult",
        callId: "orphan",
        tool: undefined,
        output: "done",
        failed: false,
      }),
    );
    // The id survives even when the name does not, which is the case that matters: a reader
    // can still pair it with the call that *does* carry a name.
    expect(item?.callId).toBe("orphan");
    expect(item?.tool).toBeNull();
  });

  test("an opaque entry and an empty reply are dropped", () => {
    // Most of what a harness narrates is a token delta or a step boundary. Dropping those
    // is sound on a channel that never claims to be complete, and is what keeps one frame
    // per reply block on the wire instead of hundreds per turn.
    expect(projectedItem(narration({ _tag: "opaque" }))).toBeUndefined();
    expect(
      projectedItem(narration({ _tag: "reply", text: "   " })),
    ).toBeUndefined();
  });

  test("thinking is its own kind, carrying the text and claiming nothing", () => {
    const item = projectedItem(
      narration({ _tag: "thinking", text: "The limiter is probably per-IP." }),
    );
    expect(item?.kind).toBe("turn.thinking");
    expect(item?.headline).toBe("Thinking");
    expect(item?.body).toBe("The limiter is probably per-IP.");
    // `activity`, like every other narration item: thinking is streamed and never stored,
    // so it has no position and nothing to resume from.
    expect(item?.origin).toBe("activity");
    expect(item?.sequence).toBeNull();
    // It is not a tool call and not a result; nothing about it is a thing that happened.
    expect(item?.callId).toBeNull();
    expect(item?.tool).toBeNull();
    expect(item?.outcome).toBeNull();
  });

  test("an empty thinking block produces nothing at all", () => {
    // Both drivers close a block they put nothing in — the probe's own run produced
    // `{ type: "thinking", thinking: "" }` — and a row saying the agent thought nothing
    // would be a claim about the model rather than a fact about the stream.
    expect(
      projectedItem(narration({ _tag: "thinking", text: "" })),
    ).toBeUndefined();
    expect(
      projectedItem(narration({ _tag: "thinking", text: " \n  " })),
    ).toBeUndefined();
  });

  test("a partial is its block's kind, streaming, with the block's id under its session", () => {
    // A6 F6: the whole text so far, and the id the finished block will share.
    const partial = projectedItem(
      narration({
        _tag: "partial",
        blockId: "msg_1:0",
        channel: "reply",
        text: "I will probe",
      }),
    );
    const finished = projectedItem(
      narration(
        {
          _tag: "reply",
          text: "I will probe the limiter.",
          blockId: "msg_1:0",
        },
        { id: 2 },
      ),
    );
    const thinking = projectedItem(
      narration({
        _tag: "partial",
        blockId: "msg_1:1",
        channel: "thinking",
        text: "Per-IP?",
      }),
    );
    expect(partial).toMatchObject({
      kind: "turn.reply",
      headline: "Reply",
      body: "I will probe",
      streaming: true,
      blockId: "ses_abc:msg_1:0",
      origin: "activity",
      sequence: null,
      id: "activity:1",
    });
    // The finished block shares the block id and is not streaming: it replaces the partial.
    expect(finished?.blockId).toBe(partial?.blockId);
    expect(finished?.streaming).toBeUndefined();
    expect(finished?.id).toBe("activity:2");
    expect(thinking).toMatchObject({
      kind: "turn.thinking",
      headline: "Thinking",
      streaming: true,
    });
    // Neither carries a call where the driver named none.
    expect(partial !== undefined && "blockCall" in partial).toBe(false);
    // A block nothing streamed carries neither field, so an old reader sees what it did.
    const plain = projectedItem(narration({ _tag: "reply", text: "Done." }));
    expect(plain !== undefined && "blockId" in plain).toBe(false);
    expect(plain !== undefined && "streaming" in plain).toBe(false);
  });

  test("U5 review: a block's model call is on the wire, under its session, the same on its partial, its finished copy and its replay", () => {
    const partial = projectedItem(
      narration({
        _tag: "partial",
        blockId: "msg_1:text:0",
        call: "msg_1",
        channel: "reply",
        text: "I will",
      }),
    );
    const thought = projectedItem(
      narration(
        {
          _tag: "thinking",
          text: "Per-IP?",
          blockId: "msg_1:reasoning:0",
          call: "msg_1",
        },
        { id: 2 },
      ),
    );
    const replayed = projectReplay({
      entries: [
        {
          type: "assistant",
          text: "",
          error: undefined,
          parts: [
            {
              _tag: "reply",
              text: "I will probe.",
              blockId: "msg_1:text:0",
              call: "msg_1",
            },
          ],
          model: undefined,
          at: 1,
        },
      ],
      subject: { _tag: "import", importId: "imp_1" },
      harnessSessionId: "ses_abc",
      users: "operator",
      fallbackAt: 0,
    }).items[0];
    expect(partial?.blockCall).toBe("ses_abc:msg_1");
    expect(thought?.blockCall).toBe("ses_abc:msg_1");
    expect(replayed?.blockCall).toBe("ses_abc:msg_1");
    // And it survives the wire.
    const wire = JSON.parse(
      JSON.stringify(Schema.encodeUnknownSync(LiveFrame)(partial)),
    ) as unknown;
    expect(
      (Schema.decodeUnknownSync(LiveFrame)(wire) as LiveItem).blockCall,
    ).toBe("ses_abc:msg_1");
  });

  test("a delta is never on the wire, and an empty partial is nothing", () => {
    expect(
      projectedItem(
        narration({
          _tag: "delta",
          blockId: "b1",
          channel: "reply",
          text: "I will",
        }),
      ),
    ).toBeUndefined();
    expect(
      projectedItem(
        narration({
          _tag: "partial",
          blockId: "b1",
          channel: "reply",
          text: " ",
        }),
      ),
    ).toBeUndefined();
  });

  test("a partial decodes, and a reader one deploy behind reads it as an ordinary reply", () => {
    const partial = projectedItem(
      narration({
        _tag: "partial",
        blockId: "b1",
        channel: "reply",
        text: "I will probe",
      }),
    );
    // Through the wire's own encoding and back, as the browser decodes a frame.
    const wire = JSON.parse(
      JSON.stringify(Schema.encodeUnknownSync(LiveFrame)(partial)),
    ) as unknown;
    expect(Schema.decodeUnknownSync(LiveFrame)(wire)).toEqual(
      partial as LiveItem,
    );
    // The item as a build without the two fields declares it: they are ignored, not refused.
    const Before = Schema.Struct(
      Struct.omit(LiveItemSchema.fields, ["blockId", "streaming"]),
    );
    const old = Schema.decodeUnknownSync(Before)(wire);
    expect(old.kind).toBe("turn.reply");
    expect(old.body).toBe("I will probe");
    // A frame from a build without them still decodes on this one.
    const older = Struct.omit(wire as Record<string, unknown>, [
      "blockId",
      "streaming",
    ]);
    expect(
      Schema.decodeUnknownSync(LiveItemSchema)(older).streaming,
    ).toBeUndefined();
    // `streaming` is only ever `true`: absence, not `false`, is "finished".
    expect(() =>
      Schema.decodeUnknownSync(LiveItemSchema)({ ...older, streaming: false }),
    ).toThrow();
  });

  test("U4: a steer taken is an item carrying the message's id, and nothing to read", () => {
    const item = projectedItem(
      narration(
        { _tag: "taken", messageIds: ["aaaaaaaabbbbbbbbccccccccdddddddd"] },
        { subject: { _tag: "import", importId: "imp_1" } },
      ),
    );
    expect(item?.kind).toBe("turn.taken");
    expect(item?.messageIds).toEqual(["aaaaaaaabbbbbbbbccccccccdddddddd"]);
    expect(item?.body).toBe("");
    expect(item?.importId).toBe("imp_1");
  });

  test("U4: a harness's error is the item a replay draws for one, its sentence as the body", () => {
    const live = projectedItem(
      narration(
        { _tag: "error", message: "Free usage limit reached." },
        { subject: { _tag: "import", importId: "imp_1" } },
      ),
    );
    const replayed = projectReplay({
      entries: [
        {
          type: "assistant",
          text: "",
          error: "Free usage limit reached.",
          parts: [],
          model: undefined,
          at: 1_700_000_000_000,
        },
      ],
      subject: { _tag: "import", importId: "imp_1" },
      harnessSessionId: "ses_1",
      users: "operator",
      fallbackAt: 0,
    }).items[0];
    const drawn = (item: LiveItem | undefined) => ({
      kind: item?.kind,
      headline: item?.headline,
      body: item?.body,
      outcome: item?.outcome,
    });
    expect(drawn(live)).toEqual({
      kind: "turn.other",
      headline: "error",
      body: "Free usage limit reached.",
      outcome: "failed",
    });
    expect(drawn(replayed)).toEqual(drawn(live));
  });

  test("U4 review 2: a replayed message carries the application's ids the driver named, and only those", () => {
    const user = (text: string, ...messageIds: string[]) => ({
      type: "user",
      text,
      error: undefined,
      parts: [],
      model: undefined,
      at: 1_700_000_000_000,
      ...(messageIds.length === 0 ? {} : { messageIds }),
    });
    const items = projectReplay({
      entries: [
        user("the opening"),
        user("and the portal", "aaaaaaaabbbbbbbbccccccccdddddddd"),
        // Two steers the harness took as one and stored as one entry (review 3).
        user(
          "MG-PAGE\nMG-OTHER",
          "11111111222222223333333344444444",
          "55555555666666667777777788888888",
        ),
      ],
      subject: { _tag: "import", importId: "imp_1" },
      harnessSessionId: "ses_1",
      users: "operator",
      fallbackAt: 0,
    }).items;
    // Three messages in a row, nothing between: each but the last carried on with the next
    // (U6 review 2), the carry naming what the message it follows names.
    expect(items.map((item) => [item.kind, item.messageIds ?? null])).toEqual([
      ["turn.operator", null],
      ["turn.carried", null],
      ["turn.operator", ["aaaaaaaabbbbbbbbccccccccdddddddd"]],
      ["turn.carried", ["aaaaaaaabbbbbbbbccccccccdddddddd"]],
      [
        "turn.operator",
        [
          "11111111222222223333333344444444",
          "55555555666666667777777788888888",
        ],
      ],
    ]);
  });

  test("U6 review 2: a message stored directly before another is carried on with it; the last one, and one a Stop ended, are not", () => {
    const at = 1_700_000_000_000;
    const user = (
      text: string,
      extra: { messageIds?: string[]; marker?: "interrupted" } = {},
    ) => ({
      type: "user",
      text,
      error: undefined,
      parts: [],
      model: undefined,
      at,
      ...extra,
    });
    const reply = (text: string) => ({
      type: "assistant",
      text,
      error: undefined,
      parts: [{ _tag: "reply" as const, text }],
      model: "claude-haiku-4-5",
      at,
    });
    const drawn = (entries: Parameters<typeof projectReplay>[0]["entries"]) =>
      projectReplay({
        entries,
        subject: { _tag: "import", importId: "imp_1" },
        harnessSessionId: "ses_1",
        users: "operator",
        fallbackAt: 0,
      }).items.map((item) =>
        item.kind === "turn.carried"
          ? `carried ${(item.messageIds ?? []).join(",")}`
          : `${item.kind}: ${item.body}`,
      );
    // What Claude Code stores when a Send now cuts a turn before it wrote anything.
    expect(
      drawn([
        user("What is 2+2?", { messageIds: ["a".repeat(32)] }),
        user("Also name a colour.", { messageIds: ["b".repeat(32)] }),
        reply("Four. Blue."),
      ]),
    ).toEqual([
      "turn.operator: What is 2+2?",
      `carried ${"a".repeat(32)}`,
      "turn.operator: Also name a colour.",
      "turn.reply: Four. Blue.",
    ]);
    // The session's last message: nothing follows it, so it is still unanswered.
    expect(drawn([user("hello"), reply("hi"), user("are you there?")])).toEqual(
      [
        "turn.operator: hello",
        "turn.reply: hi",
        "turn.operator: are you there?",
      ],
    );
    // One a Stop ended: the CLI's interrupt marker is between, and the next message is a
    // turn of its own.
    expect(
      drawn([
        user("count to a hundred"),
        user("[Request interrupted by user]", { marker: "interrupted" }),
        user("never mind"),
        reply("ok"),
      ]),
    ).toEqual([
      "turn.operator: count to a hundred",
      "turn.other: [Request interrupted by user]",
      "turn.operator: never mind",
      "turn.reply: ok",
    ]);
  });

  test("U6 review 2: a turn carried on with the next message is a `turn.carried` item naming its message, with nothing to read", () => {
    const frame = projectNarration(
      narration(
        { _tag: "carried", messageIds: ["a".repeat(32)] },
        { subject: { _tag: "import", importId: "imp_1" } },
      ),
    );
    expect(frame?._tag).toBe("item");
    const item = frame as LiveItem;
    expect([item.kind, item.body, item.messageIds, item.importId]).toEqual([
      "turn.carried",
      "",
      ["a".repeat(32)],
      "imp_1",
    ]);
    // The opening prompt has no id: the item names none, and a chat places it by where it is.
    const opening = projectNarration(
      narration(
        { _tag: "carried", messageIds: [] },
        { subject: { _tag: "import", importId: "imp_1" } },
      ),
    ) as LiveItem;
    expect(opening.messageIds).toBeUndefined();
  });

  test("a message bit sends into a worker's turn is a bubble under its sender's name (the verdict notice that was one line of bit's own is gone with F6c: nothing is pushed into a turn)", () => {
    const bubble = projectNarration(
      narration(
        { _tag: "sent", sender: "facts", text: "Facts: x", messageId: "m-f" },
        { subject: { _tag: "attempt", attemptId: "att_1" } },
      ),
    ) as LiveItem;
    expect([bubble.kind, bubble.headline]).toEqual(["turn.operator", "Facts"]);
  });

  test("a usage entry is a frame of its own, not a row in the transcript", () => {
    /*
     * A measurement about the session rather than a turn in it. If this were an item it
     * would be a row per model call in every chat on the page, and the numbers would have
     * to travel in `LiveItem`'s string fields for a browser to parse back out.
     */
    const frame = projectNarration(
      narration(
        {
          _tag: "usage",
          callId: "msg_1",
          promptTokens: 13_572,
          outputTokens: 53,
          contextLimit: 200_000,
          model: "claude-sonnet-5",
          compactionAt: 170_000,
        },
        { subject: { _tag: "round", roundId: "rnd_7" } },
      ),
    );
    expect(frame).toEqual({
      _tag: "usage",
      callId: "msg_1",
      promptTokens: 13_572,
      outputTokens: 53,
      contextLimit: 200_000,
      compactionAt: 170_000,
      // The call's own model: what a meter compares figures by (U9 review 2).
      model: "claude-sonnet-5",
      // The attribution a page with two agents on it needs to tell one meter from the
      // other. Taken from the bus's own tagged subject, never from the harness's payload.
      attemptId: null,
      roundId: "rnd_7",
      goalId: null,
      importId: null,
      at: 1_700_000_000_000,
    });
  });

  test("an unstated output count and an unknown window arrive as null, not as zero", () => {
    // `undefined` on the seam becomes `null` on the wire, which is what keeps "we have not
    // been told" from arriving as a number somebody adds to a total.
    const frame = projectNarration(
      narration({
        _tag: "usage",
        callId: "msg_2",
        promptTokens: 21_388,
        outputTokens: undefined,
        contextLimit: undefined,
        model: undefined,
        compactionAt: undefined,
      }),
    );
    expect(frame?._tag).toBe("usage");
    if (frame?._tag !== "usage") throw new Error("expected a usage frame");
    expect(frame.outputTokens).toBeNull();
    expect(frame.contextLimit).toBeNull();
    // The same for the harness's own threshold: "we have not been told" must not arrive as
    // a number a bar could be marked at.
    expect(frame.compactionAt).toBeNull();
    expect(frame.model).toBeNull();
    expect(frame.promptTokens).toBe(21_388);
  });
});

/* ── 2. Ordered delivery behind a cursor, on a real file ─────────────────────── */

describe("ordered delivery behind a durable cursor", () => {
  test("committed events arrive in store-assigned order, once each, with no gaps", async () => {
    const path = newDatabasePath();
    const frames = await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        yield* store.recordAsset(CALLER, assetInput("a"));
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({ operationId: "o-1" }),
        );
        yield* store.recordAsset(CALLER, assetInput("b"));
        return yield* Effect.promise(() =>
          framesUntil(over(store, { cursor: 0 }), caughtUp),
        );
      }),
    );

    const recorded = records(frames);
    // Ascending, contiguous, and in the order the store assigned inside its own
    // transactions. This is the day's headline claim and it is checked against real rows.
    expect(recorded.map((item) => item.sequence)).toEqual([1, 2, 3, 4]);
    expect(recorded.map((item) => item.kind)).toEqual([
      "run.started",
      "asset.recorded",
      "observation.recorded",
      "asset.recorded",
    ]);
    // Nothing appears twice.
    expect(new Set(recorded.map((item) => item.id)).size).toBe(recorded.length);
  });

  test("the opening frame says where it is reading from and what it skipped", async () => {
    const path = newDatabasePath();
    const frames = await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        yield* store.recordAsset(CALLER, assetInput("a"));
        yield* store.recordAsset(CALLER, assetInput("b"));
        return yield* Effect.promise(() =>
          framesUntil(over(store, { cursor: 0 }), caughtUp),
        );
      }),
    );
    const opened = frames[0];
    expect(opened?._tag).toBe("opened");
    if (opened?._tag !== "opened") throw new Error("no opening frame");
    expect(opened.targetId).toBe(TARGET);
    expect(opened.from).toBe(0);
    expect(opened.latest).toBe(3);
    // A client that passed a cursor is answered from exactly there, so nothing was withheld.
    expect(opened.skipped).toBe(0);
  });

  test("a client with no cursor is answered from the replay budget, and told what it missed", async () => {
    const path = newDatabasePath();
    const frames = await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        yield* store.recordAsset(CALLER, assetInput("a"));
        yield* store.recordAsset(CALLER, assetInput("b"));
        yield* store.recordAsset(CALLER, assetInput("c"));
        // Four events committed; a budget of one means only the newest is sent.
        return yield* Effect.promise(() =>
          framesUntil(over(store, { replayBudget: 1 }), caughtUp),
        );
      }),
    );
    const opened = frames[0];
    if (opened?._tag !== "opened") throw new Error("no opening frame");
    expect(opened.latest).toBe(4);
    expect(opened.from).toBe(3);
    // Said rather than swallowed: a transcript that looked complete and began part way
    // through the record would be the wrong kind of quiet.
    expect(opened.skipped).toBe(3);
    expect(records(frames).map((item) => item.sequence)).toEqual([4]);
  });

  test("a cursor is honoured exactly: only what committed after it is sent", async () => {
    const path = newDatabasePath();
    const frames = await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        yield* store.recordAsset(CALLER, assetInput("a"));
        yield* store.recordAsset(CALLER, assetInput("b"));
        return yield* Effect.promise(() =>
          framesUntil(over(store, { cursor: 2 }), caughtUp),
        );
      }),
    );
    expect(records(frames).map((item) => item.sequence)).toEqual([3]);
  });

  test("a nonsense cursor reads from the start rather than killing the connection", async () => {
    const path = newDatabasePath();
    const frames = await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        return yield* Effect.promise(() =>
          framesUntil(over(store, { cursor: -5.5 }), caughtUp),
        );
      }),
    );
    // A query string can only ask for *more* history than exists, so it is clamped. A
    // refusal here would turn a harmless URL into a dead screen.
    expect(records(frames).map((item) => item.sequence)).toEqual([1]);
  });

  test("paging does not reorder, repeat or drop anything", async () => {
    const path = newDatabasePath();
    const frames = await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        yield* store.recordAsset(CALLER, assetInput("a"));
        yield* store.recordAsset(CALLER, assetInput("b"));
        yield* store.recordAsset(CALLER, assetInput("c"));
        yield* store.recordAsset(CALLER, assetInput("d"));
        // One row per read, so the cursor is advanced five times rather than once.
        return yield* Effect.promise(() =>
          framesUntil(over(store, { cursor: 0, page: 1 }), caughtUp),
        );
      }),
    );
    const recorded = records(frames);
    expect(recorded.map((item) => item.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(recorded.map((item) => item.id)).size).toBe(5);
    // A full page must not claim to be caught up, or a long catch-up would look finished
    // while it was still arriving.
    const cursors = frames.filter((frame) => frame._tag === "cursor");
    expect(cursors.slice(0, 4).every((frame) => !frame.caughtUp)).toBe(true);
    expect(cursors[cursors.length - 1]?.caughtUp).toBe(true);
  });

  test("a caught-up reader picks up what commits next, without being told", async () => {
    const path = newDatabasePath();
    const outcome = await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        const stream = over(store, { cursor: 0 });
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<LiveFrame>();
            const fiber = yield* Effect.forkScoped(
              Stream.runForEach(stream, (frame) => Queue.offer(queue, frame)),
            );
            const collected: LiveFrame[] = [];
            const until = (done: (frames: readonly LiveFrame[]) => boolean) =>
              Effect.timeout(
                Effect.gen(function* () {
                  while (!done(collected))
                    collected.push(yield* Queue.take(queue));
                }),
                "10 seconds",
              ).pipe(Effect.orDie);

            yield* until(caughtUp);
            expect(records(collected).map((item) => item.sequence)).toEqual([
              1,
            ]);

            // Committed while the reader is sitting on a caught-up cursor. There is no
            // notification: the next bounded sweep reads the row. That is §8's guarantee —
            // a crash between commit and notification cannot strand committed work,
            // because nothing was ever notified.
            yield* store.recordAsset(CALLER, assetInput("late"));
            yield* until((frames) => records(frames).length === 2);
            yield* Fiber.interrupt(fiber);
            return records(collected).map((item) => item.sequence);
          }),
        );
      }),
    );
    expect(outcome).toEqual([1, 2]);
  });

  test("reconnecting after a cursor shows nothing the first connection already showed", async () => {
    const path = newDatabasePath();
    const outcome = await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        yield* store.recordAsset(CALLER, assetInput("a"));
        yield* store.recordAsset(CALLER, assetInput("b"));

        const first = yield* Effect.promise(() =>
          framesUntil(
            over(store, { cursor: 0, page: 2 }),
            (frames) =>
              // Stopped deliberately part way through, as a dropped connection would.
              records(frames).length >= 2,
          ),
        );
        const seen = records(first);
        const cursor = seen[seen.length - 1]?.sequence ?? 0;

        yield* store.recordAsset(CALLER, assetInput("c"));
        const second = yield* Effect.promise(() =>
          framesUntil(over(store, { cursor }), caughtUp),
        );
        return {
          firstIds: seen.map((item) => item.id),
          secondIds: records(second).map((item) => item.id),
          secondSequences: records(second).map((item) => item.sequence),
        };
      }),
    );

    // The second connection resumes strictly after the last item the first one delivered,
    // so the gap is filled and nothing is repeated. This is the protocol Day 7 builds on.
    expect(outcome.secondSequences).toEqual([3, 4]);
    expect(
      outcome.secondIds.filter((id) => outcome.firstIds.includes(id)),
    ).toEqual([]);
  });

  test("an id is the same string on a second read of the same event", async () => {
    const path = newDatabasePath();
    const outcome = await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        yield* store.recordAsset(CALLER, assetInput("a"));
        const once = yield* Effect.promise(() =>
          framesUntil(over(store, { cursor: 0 }), caughtUp),
        );
        const twice = yield* Effect.promise(() =>
          framesUntil(over(store, { cursor: 0 }), caughtUp),
        );
        return {
          once: records(once).map((item) => item.id),
          twice: records(twice).map((item) => item.id),
        };
      }),
    );
    // Which is the thing that makes a client's "I have shown this already" work across
    // connections — and therefore makes re-reading a range invisible to the operator.
    expect(outcome.twice).toEqual(outcome.once);
  });

  test("the counts the header shows and the record the transcript shows agree", async () => {
    const path = newDatabasePath();
    const outcome = await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        yield* store.recordObservation(
          CALLER,
          multiCaseInput({ operationId: "o-1" }),
        );
        const frames = yield* Effect.promise(() =>
          framesUntil(over(store, { cursor: 0 }), caughtUp),
        );
        return { counts: yield* store.counts(), frames };
      }),
    );
    // One event per committed mutation, and the transcript shows every one of them: the
    // `events` count and the length of the record channel are the same number or something
    // is being filtered that should not be.
    const counts: StoredCounts = outcome.counts;
    expect(records(outcome.frames)).toHaveLength(counts.events);
  });
});

/* ── 3. The two channels together ────────────────────────────────────────────── */

describe("the record and live activity, together", () => {
  test("an activity item claims no position, and a record item does", async () => {
    const path = newDatabasePath();
    const frames = await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        return yield* Effect.promise(() =>
          framesUntil(
            over(store, {
              cursor: 0,
              narrations: narrationsFrom([
                narration({ _tag: "reply", text: "Starting." }),
                narration(
                  { _tag: "toolCall", callId: "c1", tool: "bash", input: "{}" },
                  { id: 2 },
                ),
              ]),
            }),
            (collected) =>
              items(collected).filter((item) => item.origin === "activity")
                .length >= 2 && caughtUp(collected),
          ),
        );
      }),
    );
    const all = items(frames);
    const activity = all.filter((item) => item.origin === "activity");
    expect(activity.map((item) => item.kind)).toEqual([
      "turn.reply",
      "tool.call",
    ]);
    expect(activity.every((item) => item.sequence === null)).toBe(true);
    expect(
      all
        .filter((item) => item.origin === "record")
        .every((item) => item.sequence !== null),
    ).toBe(true);
  });

  test("partials reach only a stream that asked, and move no cursor", async () => {
    // A6 F6. The record's cursor frames are the same with partials as without: a partial
    // has no position, so a reconnect resumes exactly where it would have.
    const streamed = narrationsFrom([
      narration({
        _tag: "partial",
        blockId: "b1",
        channel: "reply",
        text: "Starting",
      }),
      narration({ _tag: "reply", text: "Starting.", blockId: "b1" }, { id: 2 }),
    ]);
    const read = (partials: boolean) =>
      withStore(newDatabasePath(), (store) =>
        Effect.gen(function* () {
          yield* seed(store);
          return yield* Effect.promise(() =>
            framesUntil(
              over(store, { cursor: 0, narrations: streamed, partials }),
              (collected) =>
                items(collected).some(
                  (item) =>
                    item.body === "Starting." && item.origin === "activity",
                ) && caughtUp(collected),
            ),
          );
        }),
      );
    const without = await read(false);
    const asked = await read(true);
    const activity = (frames: readonly LiveFrame[]) =>
      items(frames)
        .filter((item) => item.origin === "activity")
        .map((item) => [item.body, item.streaming ?? false, item.sequence]);
    expect(activity(without)).toEqual([["Starting.", false, null]]);
    expect(activity(asked)).toEqual([
      ["Starting", true, null],
      ["Starting.", false, null],
    ]);
    const cursors = (frames: readonly LiveFrame[]) =>
      frames.flatMap((frame) =>
        frame._tag === "cursor" ? [frame.sequence] : [],
      );
    expect(cursors(asked)).toEqual(cursors(without));
    expect(records(asked).map((item) => item.id)).toEqual(
      records(without).map((item) => item.id),
    );
  });

  test("A7 U8b review: a turn's end is a frame of its own, after whatever its entry drew, even when that is nothing", async () => {
    // A harness may end a turn on an `opaque` entry, Claude Code ends one on a `usage` one: a client
    // watching items alone never learned the turn was over.
    const ended = (detail: NarrationDetail, id: number): RunNarration => {
      const base = narration(detail, {
        id,
        subject: { _tag: "import", importId: "imp_1" },
      });
      return { ...base, entry: { ...base.entry, outcome: "succeeded" } };
    };
    const streamed = narrationsFrom([
      narration({ _tag: "reply", text: "Done." }, { id: 1 }),
      ended({ _tag: "opaque" }, 2),
      ended({ _tag: "error", message: "Free usage limit reached" }, 3),
    ]);
    const frames = await withStore(newDatabasePath(), (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        return yield* Effect.promise(() =>
          framesUntil(
            over(store, { cursor: 0, narrations: streamed }),
            (collected) =>
              collected.filter((frame) => frame._tag === "turnEnded").length ===
                2 && caughtUp(collected),
          ),
        );
      }),
    );
    const activity = frames.filter(
      (frame) =>
        frame._tag === "turnEnded" ||
        (frame._tag === "item" && frame.origin === "activity"),
    );
    expect(
      activity.map((frame) =>
        frame._tag === "turnEnded"
          ? ["turnEnded", frame.importId, frame.attemptId]
          : frame._tag === "item"
            ? ["item", frame.body]
            : [frame._tag],
      ),
    ).toEqual([
      ["item", "Done."],
      ["turnEnded", "imp_1", null],
      ["item", "Free usage limit reached"],
      ["turnEnded", "imp_1", null],
    ]);
  });

  test("a turn's end decodes as a live frame, and an entry without an outcome makes none", () => {
    const base = narration({ _tag: "opaque" });
    expect(turnEndedFrame(base)).toBeUndefined();
    const frame = turnEndedFrame({
      ...base,
      entry: { ...base.entry, outcome: "interrupted" },
    });
    expect(frame).toEqual({
      _tag: "turnEnded",
      attemptId: "attempt-1",
      roundId: null,
      goalId: null,
      importId: null,
      at: base.entry.at,
    });
    expect(Schema.decodeUnknownSync(LiveFrame)(frame)).toEqual(
      frame as LiveFrame,
    );
  });

  test("a narration's close is a frame about the session, not a row (A7-Q; the only connection state left after goal port D1)", () => {
    for (const state of ["closed"] as const) {
      const base = narration({
        _tag: "connection",
        state,
        reason: "",
      });
      const frame = projectNarration(base);
      expect(frame).toEqual({
        _tag: "connection",
        state,
        detail: "",
        attemptId: "attempt-1",
        roundId: null,
        goalId: null,
        importId: null,
        at: base.entry.at,
      });
      expect(Schema.decodeUnknownSync(LiveFrame)(frame)).toEqual(
        frame as LiveFrame,
      );
      // No outcome, so no turn ends with it.
      expect(turnEndedFrame(base)).toBeUndefined();
    }
  });

  test("another target's narration does not appear", async () => {
    const path = newDatabasePath();
    const frames = await withStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store);
        return yield* Effect.promise(() =>
          framesUntil(
            over(store, {
              cursor: 0,
              /**
               * Three entries, with the foreign one in the middle on purpose.
               *
               * The narration sub-stream is one ordered source, so waiting for the *third*
               * entry proves the second was reached and dropped. Waiting only for the first
               * would prove nothing: `Stream.merge` makes no promise about when it pulls
               * the next element, so "the other target's entry has not arrived yet" and
               * "it will never arrive" would look the same.
               */
              narrations: narrationsFrom([
                narration({ _tag: "reply", text: "mine" }),
                narration(
                  { _tag: "reply", text: "not mine" },
                  { id: 2, targetId: "another-target" },
                ),
                narration({ _tag: "reply", text: "also mine" }, { id: 3 }),
              ]),
            }),
            (collected) =>
              items(collected).filter((item) => item.origin === "activity")
                .length >= 2,
          ),
        );
      }),
    );
    const bodies = items(frames)
      .filter((item) => item.origin === "activity")
      .map((item) => item.body);
    expect(bodies).toEqual(["mine", "also mine"]);
  });

  test("the real narration bus reaches a watching transcript", async () => {
    const path = newDatabasePath();
    const bodies = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* ObservationStore;
          const narrations = yield* RunNarrations;
          yield* Effect.orDie(seed(store));

          const queue = yield* Queue.unbounded<LiveFrame>();
          const fiber = yield* Effect.forkScoped(
            Stream.runForEach(
              liveTranscript({
                targetId: TARGET,
                events: (after, limit) =>
                  Effect.orDie(store.eventsAfter(after, limit)),
                latestSequence: Effect.orDie(store.currentEventSequence),
                narrations,
                cursor: 0,
                sweep: "5 millis",
              }),
              (frame) => Queue.offer(queue, frame),
            ),
          );

          // Waited for rather than assumed. The bus replays nothing — `run/narration.ts` is
          // explicit that an entry published before a subscription exists is gone — so a
          // test that published immediately would be testing its own luck.
          yield* Effect.timeout(
            Effect.gen(function* () {
              while ((yield* narrations.subscriberCount) === 0) {
                yield* Effect.sleep("5 millis");
              }
            }),
            "10 seconds",
          ).pipe(Effect.orDie);

          yield* narrations.publish({
            targetId: TARGET,
            subject: { _tag: "attempt", attemptId: "attempt-1" },
            harnessSessionId: "ses_abc",
            entry: {
              type: "session.text.ended",
              sequence: 3,
              at: 1_700_000_000_000,
              outcome: undefined,
              detail: { _tag: "reply", text: "through the real bus" },
            },
          });

          const collected: LiveFrame[] = [];
          yield* Effect.timeout(
            Effect.gen(function* () {
              while (
                !items(collected).some((item) => item.origin === "activity")
              ) {
                collected.push(yield* Queue.take(queue));
              }
            }),
            "10 seconds",
          ).pipe(Effect.orDie);
          yield* Fiber.interrupt(fiber);
          return items(collected)
            .filter((item) => item.origin === "activity")
            .map((item) => item.body);
        }).pipe(
          Effect.provide(ObservationStore.layer(path)),
          Effect.provide(RunNarrations.layer),
          Effect.orDie,
        ),
      ),
    );
    expect(bodies).toEqual(["through the real bus"]);
  });
});

/* ── 4. What a connection holds, and gives back ──────────────────────────────── */

/**
 * The borrowed store's lifetime, which is the live route's one resource claim.
 *
 * `http/browserApi.ts` opens a target's store **for the length of the connection** rather
 * than of the request, and `Stream.unwrap` is what makes that true: it takes the scope the
 * borrow needs and ties it to the stream's own lifetime. That is worth a test of its own
 * because both ways of getting it wrong are invisible until they hurt. A borrow released
 * too early — a per-request `Effect.scoped` — would hand the handle back while the stream
 * was still reading through it. A borrow never released leaks a SQLite connection and its
 * WAL per browser tab that ever watched a run, and `rm -rf targets/<id>/` then races a
 * connection nobody is using, which is the one case where an operator's "it is gone" and
 * the filesystem's answer differ.
 *
 * The composition under test is the route's own, not a lookalike: the real
 * {@link liveTranscript} over a real reference-counted {@link TargetStores}, with the TTL
 * shortened because sixty seconds is the right answer for an operator and an unusable one
 * for a test.
 */
describe("what a live connection borrows", () => {
  /** Short enough to wait out; long enough that a borrow can outlive it on purpose. */
  const IDLE_TTL = Duration.millis(80);
  const PAST_TTL = Duration.millis(240);

  const withFleet = <A>(
    use: (
      stores: TargetStores["Service"],
    ) => Effect.Effect<A, never, Scope.Scope>,
  ): Promise<A> => {
    const root = join(mkdtempSync(join(tmpdir(), "bit-live-fleet-")), "fleet");
    directories.push(root);
    const fleet = FleetStore.layer(fleetRootsAt(root));
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const registry = yield* FleetStore;
          yield* registry.register({
            targetId: TARGET,
            name: TARGET,
            scopeNote: "",
          });
          // The sweep is what records a target's schema state, and the resolver refuses a
          // target no sweep has looked at. Not setup noise: it is the ordering `main.ts`
          // observes too.
          yield* registry.migrateFleet();
          yield* seedEveryTargetsTestAgents;
          const stores = yield* TargetStores;
          return yield* use(stores);
        }).pipe(
          Effect.provide(
            TargetStores.layerWith({ idleTimeToLive: IDLE_TTL }).pipe(
              Layer.provide(fleet),
            ),
          ),
          Effect.provide(fleet),
          Effect.orDie,
        ),
      ),
    );
  };

  /** The route's own composition: the borrow's scope is the stream's, through `unwrap`. */
  const connection = (
    stores: TargetStores["Service"],
  ): Stream.Stream<LiveFrame> =>
    Stream.unwrap(
      Effect.map(Effect.orDie(stores.open(TARGET)), (store) =>
        liveTranscript({
          targetId: TARGET,
          events: (after, limit) =>
            Effect.orDie(store.eventsAfter(after, limit)),
          latestSequence: Effect.orDie(store.currentEventSequence),
          narrations: NO_NARRATION,
          cursor: 0,
          sweep: "5 millis",
        }),
      ),
    );

  test("the handle is held for as long as the connection reads, past the idle TTL", async () => {
    const observed = await withFleet((stores) =>
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<LiveFrame>();
        const fiber = yield* Effect.forkScoped(
          Stream.runForEach(connection(stores), (frame) =>
            Queue.offer(queue, frame),
          ),
        );
        // Read something, so the borrow is demonstrably in use rather than merely taken.
        yield* Effect.timeout(Queue.take(queue), "10 seconds").pipe(
          Effect.orDie,
        );
        // Three times the TTL with the connection open. Reference counting is what makes
        // this safe: nothing can take the handle from a caller still inside its scope.
        yield* Effect.sleep(PAST_TTL);
        const held = [...(yield* stores.openTargetIds)];
        yield* Fiber.interrupt(fiber);
        return held;
      }),
    );
    expect(observed).toEqual([TARGET]);
  });

  test("the handle is given back when the connection is interrupted, and then closed", async () => {
    const timeline = await withFleet((stores) =>
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<LiveFrame>();
        const fiber = yield* Effect.forkScoped(
          Stream.runForEach(connection(stores), (frame) =>
            Queue.offer(queue, frame),
          ),
        );
        yield* Effect.timeout(Queue.take(queue), "10 seconds").pipe(
          Effect.orDie,
        );
        // What a browser closing its tab does: the stream is interrupted mid-read, with no
        // chance to finish tidily.
        yield* Fiber.interrupt(fiber);
        // Released, not closed: within the TTL the handle stays warm so the next watcher
        // of the same target reuses it instead of re-opening and re-migrating the file.
        const warm = [...(yield* stores.openTargetIds)];
        yield* Effect.sleep(PAST_TTL);
        const cold = [...(yield* stores.openTargetIds)];
        return { warm, cold };
      }),
    );

    expect(timeline.warm).toEqual([TARGET]);
    // Gone, so the file handle and its WAL are gone with it. This is the half that would
    // have leaked one connection per tab that ever watched a run.
    expect(timeline.cold).toEqual([]);
  });

  test("two watchers of one target share a handle, and the last one out releases it", async () => {
    const timeline = await withFleet((stores) =>
      Effect.gen(function* () {
        const run = () =>
          Effect.forkScoped(
            Stream.runForEach(connection(stores), () => Effect.void),
          );
        const first = yield* run();
        const second = yield* run();
        yield* Effect.sleep(Duration.millis(30));
        const both = [...(yield* stores.openTargetIds)];

        yield* Fiber.interrupt(first);
        yield* Effect.sleep(PAST_TTL);
        // Still open, because the second watcher is still holding it: the TTL applies to an
        // *unborrowed* handle, which is the distinction reference counting buys.
        const stillHeld = [...(yield* stores.openTargetIds)];

        yield* Fiber.interrupt(second);
        yield* Effect.sleep(PAST_TTL);
        return { both, stillHeld, after: [...(yield* stores.openTargetIds)] };
      }),
    );

    // One handle for two watchers, which matters because SQLite has one write lock per
    // file: two connections would queue behind each other for nothing.
    expect(timeline.both).toEqual([TARGET]);
    expect(timeline.stillHeld).toEqual([TARGET]);
    expect(timeline.after).toEqual([]);
  });
});

/* ── The replay's own bodies (A6 F10 review) ─────────────────────────────────── */

describe("projecting a replay", () => {
  const long = "x".repeat(NARRATION_FIELD_MAX * 3);
  const entry = (over: Partial<MessageEntry>): MessageEntry => ({
    type: "user",
    text: "",
    error: undefined,
    parts: [],
    model: undefined,
    at: 1,
    ...over,
  });
  const replay = (
    entries: readonly MessageEntry[],
    users: "operator" | "other" = "operator",
  ) =>
    projectReplay({
      entries,
      subject: { _tag: "import", importId: "imp_1" },
      harnessSessionId: "ses_1",
      users,
      fallbackAt: 0,
    }).items;
  const capped = (body: string | undefined) =>
    body !== undefined &&
    body.length === NARRATION_FIELD_MAX + NARRATION_TRUNCATED_MARK.length &&
    body.endsWith(NARRATION_TRUNCATED_MARK);

  test("every body a stored entry supplies is capped as a live part's is, and says so", () => {
    const items = replay([
      entry({ text: long }),
      entry({ type: "system", text: long }),
      entry({ type: "assistant", text: long }),
      entry({ type: "assistant", error: long }),
    ]);
    expect(
      items.map((item) => [item.kind, item.headline, capped(item.body)]),
    ).toEqual([
      ["turn.operator", "You", true],
      ["turn.other", "system", true],
      // A finished reply has its own, larger cap (A6 U5 review): 12,000 characters is whole.
      ["turn.reply", "Reply", false],
      ["turn.other", "error", true],
    ]);
    expect(items[2]?.body).toBe(long);
    // A planner round's `user` entry, the other way a `user` entry is drawn.
    expect(capped(replay([entry({ text: long })], "other")[0]?.body)).toBe(
      true,
    );
    // And a short one is untouched.
    expect(replay([entry({ text: "add acme.com" })])[0]?.body).toBe(
      "add acme.com",
    );
  });

  test("U5 review: a finished reply keeps up to 32,000 characters, replayed as live, and says where it cut", () => {
    const huge = "y".repeat(REPLY_FIELD_MAX + 500);
    const fromText = replay([entry({ type: "assistant", text: huge })])[0];
    const fromPart = replay([
      entry({
        type: "assistant",
        parts: [{ _tag: "reply", text: truncateReply(huge), blockId: "m:0" }],
      }),
    ])[0];
    for (const item of [fromText, fromPart]) {
      expect(item?.body.length).toBe(
        REPLY_FIELD_MAX + NARRATION_TRUNCATED_MARK.length,
      );
      expect(item?.body.endsWith(NARRATION_TRUNCATED_MARK)).toBe(true);
    }
    // Thinking is not a reply: it keeps the field cap.
    expect(truncateNarration("t".repeat(REPLY_FIELD_MAX)).length).toBe(
      NARRATION_FIELD_MAX + NARRATION_TRUNCATED_MARK.length,
    );
  });

  test("a user entry the harness wrote itself is drawn as what it marks, never as the operator", () => {
    const note = "[Request interrupted by user for tool use]";
    for (const users of ["operator", "other"] as const) {
      expect(
        replay([entry({ text: note, marker: "interrupted" })], users).map(
          (item) => [item.kind, item.headline, item.body],
        ),
      ).toEqual([["turn.other", "interrupted", note]]);
    }
  });
});
