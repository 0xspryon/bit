/**
 * The Observations page's and the Event log's reads against a real SQLite file (round
 * obev): every observation of the target across all goals, dismissed ones included, newest
 * first, with each filter run here, the paging, the five triage states and one record in
 * full; the event log newest first with its search and kind groups.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { multiCaseInput } from "./fixtures";
import { ObservationStore, callerScopeOf, type AttemptCaller } from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  // Left for the system's own /tmp cleaning: a test file never deletes recursively here.
  directories.length = 0;
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-target-reads-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const onStore = <A, E>(
  path: string,
  use: (store: Store) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.flatMap(ObservationStore, use).pipe(
      Effect.scoped,
      Effect.provide(ObservationStore.layer(path)),
      Effect.orDie,
    ),
  );

const T = "acme";

const seed = (
  store: Store,
  attemptId: string,
  goal: { id: string; title: string },
  intentId: string,
) =>
  store.seedAttempt({
    targetId: T,
    goalId: goal.id,
    goal: goal.title,
    intentId,
    question: `Question of ${intentId}?`,
    attemptId,
    workerId: "worker-1",
    harnessInstanceId: "pi-main",
    providerId: "openai",
    modelId: "gpt-5.6-luna",
    modelOptions: null,
    harnessSessionId: `ses_${attemptId}`,
    chain: { run: 1, index: 0, worker: "{}", resumedFrom: null },
  });

const callerFor = (attemptId: string, intentId: string): AttemptCaller => ({
  _tag: "attempt",
  callerScope: callerScopeOf({ _tag: "attempt", targetId: T, attemptId }),
  targetId: T,
  intentId,
  attemptId,
  harnessSessionId: `ses_${attemptId}`,
  workerId: "worker-1",
  attemptFence: 0,
});

const REQUESTS = [{ caidoId: "5010", kind: "sent" as const }];

const GOAL_A = { id: "goal-a", title: "IDOR across customers" };
const GOAL_B = { id: "goal-b", title: "Session handling" };

/**
 * Two goals. Goal A's attempt records a negative, then four positives through the triager:
 * valid, pending, pending then dismissed by the operator, and pending then re-triaged (a
 * run open). Goal B's records one inconclusive observation about a refund.
 */
const seedTarget = (store: Store) =>
  Effect.gen(function* () {
    yield* seed(store, "att-a", GOAL_A, "intent-a");
    yield* seed(store, "att-b", GOAL_B, "intent-b");
    const a = callerFor("att-a", "intent-a");
    yield* store.recordObservation(
      a,
      multiCaseInput({
        operationId: "op-neg",
        outcome: "negative",
        testedClaim: "An order is returned only to its owner.",
        resultLine: "Customer B got a 404 for order 1042.",
      }),
    );
    const positive = (operationId: string, testedClaim: string) =>
      Effect.gen(function* () {
        const begun = yield* store.beginTriage(
          a,
          multiCaseInput({
            operationId,
            outcome: "positive",
            testedClaim,
            requests: REQUESTS,
          }),
        );
        if (begun._tag !== "started") throw new Error(begun._tag);
        return begun.triageId;
      });
    const valid = yield* positive(
      "op-valid",
      "The CSRF token changes per login.",
    );
    yield* store.settleTriage(valid, { status: "valid", reason: "ok" });
    const pending = yield* positive(
      "op-pending",
      "The prefs cookie names the uid.",
    );
    yield* store.settleTriage(pending, {
      status: "pending",
      cause: "proxy_unreachable",
      reason: null,
    });
    const dismissed = yield* positive(
      "op-dismissed",
      "GET /api/profile returns only the caller's profile.",
    );
    yield* store.settleTriage(dismissed, {
      status: "pending",
      cause: "triager_failed",
      reason: null,
    });
    yield* store.resolvePendingTriage(dismissed, {
      status: "dismissed",
      decidedBy: "operator",
      reason: "The response is the caller's own profile.",
    });
    const checking = yield* positive(
      "op-checking",
      "Coupon codes are tied to their account.",
    );
    yield* store.settleTriage(checking, {
      status: "pending",
      cause: "timed_out",
      reason: null,
    });
    yield* store.startTriageRun({
      runId: "run-again",
      triageId: checking,
      trigger: "operator",
      definitionId: "triager",
      harnessSessionId: "ses_run-again",
      instanceId: "cc-main",
      driver: "claude-code",
      providerId: "anthropic",
      modelId: "claude-haiku-4-5",
      model: "claude-haiku-4-5",
      thinking: "low",
    });
    yield* store.recordObservation(
      callerFor("att-b", "intent-b"),
      multiCaseInput({
        operationId: "op-inc",
        outcome: "inconclusive",
        inconclusiveReason: "precondition_unreachable",
        testedClaim: "A refund can be issued twice for one order.",
        resultLine: "No order could be moved to the refundable state.",
      }),
    );
    return { valid, pending, dismissed, checking };
  });

const page = (
  store: Store,
  over: {
    q?: string;
    outcome?: "positive" | "negative" | "inconclusive" | "triage_pending";
    goal?: string;
    page?: number;
    pageSize?: number;
  } = {},
) =>
  store.targetObservationsPage({
    ...over,
    page: over.page ?? 1,
    pageSize: over.pageSize ?? 25,
  });

describe("the Observations page's read", () => {
  test("every observation of the target, across both goals, newest first, dismissed included; the rail's count is the same number", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seedTarget(store);
        return {
          all: yield* page(store),
          counts: yield* store.counts(),
          counted: yield* store.observationsForIntent("intent-a"),
        };
      }),
    );
    const rows = read.all.observations;
    expect(read.all.total).toBe(6);
    expect(read.all.all).toBe(6);
    expect(rows.length).toBe(6);
    const sequences = rows.map((row) => row.sequence);
    expect(sequences).toEqual([...sequences].sort((x, y) => y - x));
    expect(new Set(rows.map((row) => row.goalId))).toEqual(
      new Set([GOAL_A.id, GOAL_B.id]),
    );
    expect(rows[0]?.goalTitle).toBe(GOAL_B.title);
    // The rail counts every record; the goal-scoped reads still leave the dismissed out.
    expect(read.counts.observations).toBe(6);
    expect(read.counted.length).toBe(4);
    expect(read.all.goals.map((goal) => goal.goalId).sort()).toEqual([
      GOAL_A.id,
      GOAL_B.id,
    ]);
  });

  test("a positive's triage reads in its state: valid, pending with its cause, being checked, dismissed by you with your reason", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seedTarget(store);
        return yield* page(store, { outcome: "positive" });
      }),
    );
    const byClaim = new Map(
      read.observations.map((row) => [row.testedClaim, row.triage]),
    );
    expect(byClaim.get("The CSRF token changes per login.")?.status).toBe(
      "valid",
    );
    expect(byClaim.get("The prefs cookie names the uid.")).toMatchObject({
      status: "pending",
      cause: "proxy_unreachable",
    });
    expect(byClaim.get("Coupon codes are tied to their account.")?.status).toBe(
      "checking",
    );
    expect(
      byClaim.get("GET /api/profile returns only the caller's profile."),
    ).toMatchObject({
      status: "dismissed",
      decidedBy: "operator",
      reason: "The response is the caller's own profile.",
    });
    expect(read.total).toBe(4);
    expect(read.observations.every((row) => row.outcome === "positive")).toBe(
      true,
    );
  });

  test("each filter runs on the server: outcome, triage pending, goal, and the search over claim and result line", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seedTarget(store);
        return {
          negative: yield* page(store, { outcome: "negative" }),
          inconclusive: yield* page(store, { outcome: "inconclusive" }),
          pending: yield* page(store, { outcome: "triage_pending" }),
          goalB: yield* page(store, { goal: GOAL_B.id }),
          claim: yield* page(store, { q: "REFUND" }),
          result: yield* page(store, { q: "404 for order" }),
          wildcard: yield* page(store, { q: "%" }),
          none: yield* page(store, { q: "refund", goal: GOAL_A.id }),
        };
      }),
    );
    expect(read.negative.observations.map((row) => row.testedClaim)).toEqual([
      "An order is returned only to its owner.",
    ]);
    expect(
      read.inconclusive.observations.map((row) => row.inconclusiveReason),
    ).toEqual(["precondition_unreachable"]);
    // Pending, and pending with a check running: both still wait for a decision.
    expect(
      read.pending.observations.map((row) => row.testedClaim).sort(),
    ).toEqual([
      "Coupon codes are tied to their account.",
      "The prefs cookie names the uid.",
    ]);
    expect(read.goalB.observations.map((row) => row.goalId)).toEqual([
      GOAL_B.id,
    ]);
    expect(read.claim.total).toBe(1);
    expect(read.result.observations.map((row) => row.testedClaim)).toEqual([
      "An order is returned only to its owner.",
    ]);
    expect(read.wildcard.total).toBe(0);
    expect(read.none.total).toBe(0);
    expect(read.none.all).toBe(6);
  });

  test("pages the filtered set; a page past the end is the last page", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seedTarget(store);
        return {
          first: yield* page(store, { pageSize: 4 }),
          second: yield* page(store, { pageSize: 4, page: 2 }),
          past: yield* page(store, { pageSize: 4, page: 9 }),
          positives: yield* page(store, {
            outcome: "positive",
            pageSize: 3,
            page: 2,
          }),
        };
      }),
    );
    expect(read.first.observations.length).toBe(4);
    expect(read.second.observations.length).toBe(2);
    expect(read.second.page).toBe(2);
    expect(read.past.page).toBe(2);
    expect(read.past.observations.map((row) => row.observationId)).toEqual(
      read.second.observations.map((row) => row.observationId),
    );
    expect(
      new Set([
        ...read.first.observations.map((row) => row.observationId),
        ...read.second.observations.map((row) => row.observationId),
      ]).size,
    ).toBe(6);
    expect(read.positives.total).toBe(4);
    expect(read.positives.observations.length).toBe(1);
  });

  test("one record in full: the dismissed one with its claim, the intent and attempt it was recorded under; an unknown id is undefined", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seedTarget(store);
        const rows = yield* page(store, { outcome: "positive" });
        const dismissed = rows.observations.find(
          (row) => row.triage?.status === "dismissed",
        );
        if (dismissed === undefined) throw new Error("no dismissed row");
        return {
          detail: yield* store.targetObservationDetail(dismissed.observationId),
          missing: yield* store.targetObservationDetail("obs_nope"),
        };
      }),
    );
    expect(read.missing).toBeUndefined();
    const detail = read.detail;
    expect(detail?.row.triage?.status).toBe("dismissed");
    expect(detail?.triage?.status).toBe("dismissed");
    expect(detail?.triage?.decidedBy).toBe("operator");
    expect(detail?.observation._tag).toBe("caseBased");
    expect(detail?.observation.requests?.map((each) => each.caidoId)).toEqual([
      "5010",
    ]);
    expect(detail?.intent).toEqual({
      intentId: "intent-a",
      question: "Question of intent-a?",
    });
    expect(detail?.attempt.attemptId).toBe("att-a");
    expect(detail?.attempt.running).toBe(true);
  });
});

describe("the Event log's read", () => {
  test("newest first; the kind groups and the search run on the server", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seedTarget(store);
        return {
          all: yield* store.eventsPage({ groups: [], page: 1, pageSize: 50 }),
          triage: yield* store.eventsPage({
            groups: ["triage"],
            page: 1,
            pageSize: 50,
          }),
          observations: yield* store.eventsPage({
            groups: ["observations"],
            page: 1,
            pageSize: 50,
          }),
          label: yield* store.eventsPage({
            q: "dismissed by you",
            groups: [],
            page: 1,
            pageSize: 50,
          }),
          payload: yield* store.eventsPage({
            q: "refund",
            groups: ["observations"],
            page: 1,
            pageSize: 50,
          }),
          nothing: yield* store.eventsPage({
            q: "refund",
            groups: ["scope"],
            page: 1,
            pageSize: 50,
          }),
          paged: yield* store.eventsPage({ groups: [], page: 2, pageSize: 3 }),
        };
      }),
    );
    const sequences = read.all.events.map((event) => event.sequence);
    expect(sequences.length).toBeGreaterThan(5);
    expect(sequences).toEqual([...sequences].sort((x, y) => y - x));
    expect(read.all.total).toBe(read.all.all);
    expect(read.triage.events.length).toBeGreaterThan(0);
    expect(
      read.triage.events.every((event) =>
        event.kind.startsWith("observation.triage."),
      ),
    ).toBe(true);
    expect(
      read.observations.events.every(
        (event) => event.kind === "observation.recorded",
      ),
    ).toBe(true);
    expect(read.label.events.map((event) => event.kind)).toEqual([
      "observation.triage.operator_dismissed",
    ]);
    expect(read.payload.total).toBe(1);
    expect(read.nothing.total).toBe(0);
    expect(read.paged.events.map((event) => event.sequence)).toEqual(
      sequences.slice(3, 6),
    );
    // The names the rows link to: the attempt's goal, through its intent.
    expect(read.all.attempts.get("att-a")?.goalId).toBe(GOAL_A.id);
    expect(read.all.goals.get(GOAL_B.id)).toBe(GOAL_B.title);
    // A filtered page names no goal itself; each row's goal still comes through its attempt.
    expect(read.observations.events.length).toBeGreaterThan(0);
    for (const event of read.observations.events) {
      const goalId = read.observations.attempts.get(
        event.attemptId ?? "",
      )?.goalId;
      expect(goalId).toBeDefined();
      expect(read.observations.goals.get(goalId ?? "")).toBeDefined();
    }
    expect(read.observations.goals.get(GOAL_A.id)).toBe(GOAL_A.title);
  });
});
