/**
 * A target's facts against a real SQLite file (findings loop F2): every statement of
 * `factStore.ts`, every transition, which of them move the revision, the set of an old
 * revision rebuilt, a bulk decline as one transaction, and the revision an attempt and its
 * observations are stamped with.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { derivedFactId, type FactWriter } from "./factStore";
import { multiCaseInput } from "./fixtures";
import { ObservationStore, type AttemptCaller } from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  // Left for the system's own /tmp cleaning: a test file never deletes recursively here.
  directories.length = 0;
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-fact-store-"));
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

/** The refusal's reason, or "ok". */
const reasonOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(effect), (result) =>
    result._tag === "Success"
      ? "ok"
      : ((result.failure as { reason?: string }).reason ?? "failed"),
  );

const T = "acme";

const seed = (
  store: Store,
  attemptId: string,
  over: { factsRevision?: number; intentId?: string } = {},
) =>
  store.seedAttempt({
    targetId: T,
    goalId: "goal-1",
    goal: "Account isolation",
    intentId: over.intentId ?? "intent-1",
    question: "Can one account list another's invoices?",
    attemptId,
    workerId: "worker-1",
    harnessInstanceId: "pi-main",
    providerId: "openai",
    modelId: "gpt-5.6-luna",
    modelOptions: null,
    harnessSessionId: `ses_${attemptId}`,
    chain: { run: 1, index: 1, worker: "{}", resumedFrom: null },
    ...(over.factsRevision === undefined
      ? {}
      : { factsRevision: over.factsRevision }),
  });

const worker = (attemptId = "att-1"): FactWriter => ({
  targetId: T,
  callerScope: `${T}/attempt/${attemptId}`,
  role: "worker",
  intentId: "intent-1",
  attemptId,
});

const save = (
  store: Store,
  operationId: string,
  body: string,
  writer: FactWriter = worker(),
  sourceObservationId: string | null = null,
) =>
  store.savePendingFact(writer, {
    operationId,
    body,
    why: `why ${operationId}`,
    sourceObservationId,
  });

const bodiesAt = (store: Store, revision?: number) =>
  Effect.map(store.approvedFactsAt(T, revision), (set) => ({
    revision: set.revision,
    bodies: set.facts.map((fact) => fact.body),
  }));

const factEvents = (store: Store) =>
  Effect.map(store.eventsAfter(0), (events) =>
    events
      .filter((event) => event.kind.startsWith("fact."))
      .map((event) => ({
        kind: event.kind,
        subject: event.subjectId,
        scope: event.callerScope,
        payload: event.payload as Record<string, unknown>,
      })),
  );

describe("a target's facts", () => {
  test("a new target has none: revision 0, nothing approved, nothing pending", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.all({
        revision: store.factsRevision(T),
        set: store.approvedFactsAt(T),
        page: store.factsForTarget(T),
        pending: store.pendingFactCount(T),
      }),
    );
    expect(read).toEqual({
      revision: 0,
      set: { revision: 0, facts: [] },
      page: { targetId: T, revision: 0, approved: [], pending: [] },
      pending: 0,
    });
  });

  test("a fact the operator writes is approved on save, moves the revision and is logged", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const first = yield* store.writeFact(
          T,
          "Two test accounts: alice, bob.",
        );
        const second = yield* store.writeFact(
          T,
          "Do not touch password reset.",
        );
        return {
          first,
          second,
          set: yield* bodiesAt(store),
          page: yield* store.factsForTarget(T),
          events: yield* factEvents(store),
        };
      }),
    );
    expect([read.first.revision, read.second.revision]).toEqual([1, 2]);
    // The prompt's order: oldest first, so a new fact is added at the end.
    expect(read.set).toEqual({
      revision: 2,
      bodies: [
        "Two test accounts: alice, bob.",
        "Do not touch password reset.",
      ],
    });
    // The page's order: newest first.
    expect(read.page.approved.map((fact) => fact.body)).toEqual([
      "Do not touch password reset.",
      "Two test accounts: alice, bob.",
    ]);
    expect(read.page.approved[0]).toMatchObject({
      status: "approved",
      agent: null,
      why: null,
      source: null,
      approvedWithEdits: false,
      editedAt: null,
    });
    expect(read.page.approved[0]?.approvedAt).not.toBeNull();
    expect(read.events.map((event) => [event.kind, event.scope])).toEqual([
      ["fact.written", `${T}/operator`],
      ["fact.written", `${T}/operator`],
    ]);
    expect(read.events[1]?.payload["revision"]).toBe(2);
  });

  test("an agent's save is pending: no revision, in no agent's set, attributed to its attempt, intent and goal", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const observation = yield* store.recordObservation(
          {
            _tag: "attempt",
            callerScope: `${T}/attempt/att-1`,
            targetId: T,
            intentId: "intent-1",
            attemptId: "att-1",
            harnessSessionId: "ses_att-1",
            workerId: "worker-1",
            attemptFence: 0,
          } satisfies AttemptCaller,
          multiCaseInput(),
        );
        const saved = yield* save(
          store,
          "op-1",
          "The tenant is the X-Org header.",
          worker(),
          observation.observationId,
        );
        return {
          saved,
          observationId: observation.observationId,
          revision: yield* store.factsRevision(T),
          set: yield* bodiesAt(store),
          page: yield* store.factsForTarget(T),
          pending: yield* store.pendingFactCount(T),
          events: yield* factEvents(store),
        };
      }),
    );
    expect(read.saved).toEqual({
      id: derivedFactId(`${T}/attempt/att-1`, "op-1"),
      status: "pending",
      replayed: false,
    });
    expect(read.revision).toBe(0);
    expect(read.set.bodies).toEqual([]);
    expect(read.pending).toBe(1);
    expect(read.page.approved).toEqual([]);
    expect(read.page.pending).toHaveLength(1);
    expect(read.page.pending[0]).toMatchObject({
      id: read.saved.id,
      status: "pending",
      body: "The tenant is the X-Org header.",
      why: "why op-1",
      source: {
        observationId: read.observationId,
        goalId: "goal-1",
        intentId: "intent-1",
      },
      approvedAt: null,
      approvedWithEdits: false,
      agent: {
        role: "worker",
        goalId: "goal-1",
        goalTitle: "Account isolation",
        intentId: "intent-1",
        intentQuestion: "Can one account list another's invoices?",
        attemptId: "att-1",
        attemptNumber: 1,
        workerNumber: 2,
        attemptRunning: true,
        harness: "pi-main",
        harnessSessionId: "ses_att-1",
      },
    });
    expect(read.events).toHaveLength(1);
    expect(read.events[0]).toMatchObject({
      kind: "fact.saved",
      subject: read.saved.id,
      scope: `${T}/attempt/att-1`,
    });
  });

  test("a retry under the same operation id answers the same fact and writes nothing; other input is a conflict", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const first = yield* save(store, "op-1", "A fact.");
        const again = yield* save(store, "op-1", "A fact.");
        const conflict = yield* reasonOf(save(store, "op-1", "Another fact."));
        // Another caller's same operation id is its own fact.
        yield* seed(store, "att-2");
        const other = yield* save(store, "op-1", "A fact.", worker("att-2"));
        return {
          first,
          again,
          conflict,
          other,
          pending: yield* store.pendingFactCount(T),
          saved: (yield* factEvents(store)).length,
        };
      }),
    );
    expect(read.again).toEqual({ ...read.first, replayed: true });
    expect(read.conflict).toBe("conflict");
    expect(read.other.id).not.toBe(read.first.id);
    expect(read.pending).toBe(2);
    expect(read.saved).toBe(2);
  });

  test("a source observation this target does not hold is refused, and nothing is saved", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const refused = yield* Effect.result(
          save(store, "op-1", "A fact.", worker(), "obs_no_such"),
        );
        return {
          refused:
            refused._tag === "Failure"
              ? (refused.failure as { reason?: string; detail?: string })
              : undefined,
          pending: yield* store.pendingFactCount(T),
          // The operation id is still free for the corrected call.
          retried: yield* save(store, "op-1", "A fact."),
        };
      }),
    );
    expect(read.refused?.reason).toBe("invalid");
    expect(read.refused?.detail).toContain("leave source_observation_id out");
    expect(read.pending).toBe(0);
    expect(read.retried.replayed).toBe(false);
  });

  test("a planner stage's and the goal agent's fact name their goal, with no attempt", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        yield* save(store, "op-main", "From the main agent.", {
          targetId: T,
          callerScope: `${T}/round/rnd-1`,
          role: "main",
          goalId: "goal-1",
          roundId: "rnd-1",
          stage: null,
        });
        yield* save(store, "op-chal", "From a challenger.", {
          targetId: T,
          callerScope: `${T}/round/rnd-1/stage/1`,
          role: "challenger",
          goalId: "goal-1",
          roundId: "rnd-1",
          stage: 1,
        });
        yield* save(store, "op-goal", "From the goal agent.", {
          targetId: T,
          callerScope: `${T}/goal/goal-1/gas-1`,
          role: "goal",
          goalId: "goal-1",
          goalSessionId: "gas-1",
        });
        return (yield* store.factsForTarget(T)).pending.map((fact) => [
          fact.body,
          fact.agent?.role,
          fact.agent?.goalTitle,
          fact.agent?.attemptId,
          fact.agent?.attemptRunning,
        ]);
      }),
    );
    expect(
      read.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ["From a challenger.", "challenger", "Account isolation", null, null],
      ["From the goal agent.", "goal", "Account isolation", null, null],
      ["From the main agent.", "main", "Account isolation", null, null],
    ]);
  });

  test("approve as written and approve with edits each move the revision once; the edit keeps the agent's wording", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const a = yield* save(store, "op-a", "429 means blocked.");
        const b = yield* save(store, "op-b", "Amounts are in cents.");
        const approvedB = yield* store.approveFact(T, b.id);
        const approvedA = yield* store.approveFact(
          T,
          a.id,
          "A 429 means wait 10 seconds and retry.",
        );
        return {
          revisions: [approvedB.revision, approvedA.revision],
          set: yield* bodiesAt(store),
          page: yield* store.factsForTarget(T),
          events: yield* factEvents(store),
          ids: { a: a.id, b: b.id },
          again: yield* reasonOf(store.approveFact(T, a.id)),
        };
      }),
    );
    expect(read.revisions).toEqual([1, 2]);
    expect(read.set).toEqual({
      revision: 2,
      bodies: [
        "Amounts are in cents.",
        "A 429 means wait 10 seconds and retry.",
      ],
    });
    expect(read.page.pending).toEqual([]);
    const byId = new Map(read.page.approved.map((fact) => [fact.id, fact]));
    expect(byId.get(read.ids.a)).toMatchObject({
      body: "A 429 means wait 10 seconds and retry.",
      approvedWithEdits: true,
      // Who saved it, and why, stay on the approved fact.
      why: "why op-a",
      agent: { role: "worker", attemptId: "att-1" },
    });
    expect(byId.get(read.ids.b)).toMatchObject({
      body: "Amounts are in cents.",
      approvedWithEdits: false,
    });
    const approvals = read.events.filter(
      (event) => event.kind === "fact.approved",
    );
    expect(approvals.map((event) => event.payload["savedBody"])).toEqual([
      undefined,
      "429 means blocked.",
    ]);
    // An approved fact is not approved twice, and the revision did not move for the try.
    expect(read.again).toBe("not_pending");
  });

  test("an edit moves the revision and logs the old wording; the same text spends none; a retire removes it from the set and the page", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const one = yield* store.writeFact(T, "The limit is 5 a second.");
        const two = yield* store.writeFact(T, "Carol is an admin.");
        const same = yield* store.editFact(
          T,
          one.id,
          "The limit is 5 a second.",
        );
        const edited = yield* store.editFact(
          T,
          one.id,
          "The limit is 20 a second.",
        );
        const retired = yield* store.retireFact(T, two.id);
        return {
          revisions: [
            one.revision,
            two.revision,
            same.revision,
            edited.revision,
            retired.revision,
          ],
          set: yield* bodiesAt(store),
          page: yield* store.factsForTarget(T),
          events: yield* factEvents(store),
          // No restore: a retired fact is not on the page, so nothing moves it again.
          again: [
            yield* reasonOf(store.retireFact(T, two.id)),
            yield* reasonOf(store.editFact(T, two.id, "Back again.")),
            yield* reasonOf(store.approveFact(T, two.id)),
          ],
          final: yield* store.factsRevision(T),
        };
      }),
    );
    expect(read.revisions).toEqual([1, 2, 2, 3, 4]);
    expect(read.set).toEqual({
      revision: 4,
      bodies: ["The limit is 20 a second."],
    });
    expect(read.page.approved.map((fact) => fact.body)).toEqual([
      "The limit is 20 a second.",
    ]);
    expect(read.page.approved[0]?.editedAt).not.toBeNull();
    expect(
      read.events
        .filter((event) => event.kind !== "fact.written")
        .map((event) => [
          event.kind,
          event.payload["previousBody"] ?? event.payload["body"],
          event.payload["revision"],
        ]),
    ).toEqual([
      ["fact.edited", "The limit is 5 a second.", 3],
      ["fact.retired", "Carol is an admin.", 4],
    ]);
    expect(read.again).toEqual(["unknown", "unknown", "unknown"]);
    expect(read.final).toBe(4);
  });

  test("the approved set of any revision is rebuilt from the history", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const a = yield* store.writeFact(T, "A1"); // 1
        const b = yield* store.writeFact(T, "B1"); // 2
        yield* store.editFact(T, a.id, "A2"); // 3
        const c = yield* save(store, "op-c", "C-as-saved");
        yield* store.approveFact(T, c.id, "C1"); // 4
        yield* store.retireFact(T, b.id); // 5
        yield* store.editFact(T, c.id, "C2"); // 6
        const at: Record<number, readonly string[]> = {};
        for (const revision of [0, 1, 2, 3, 4, 5, 6])
          at[revision] = (yield* bodiesAt(store, revision)).bodies;
        return {
          at,
          current: yield* bodiesAt(store),
          // A revision the target has not reached yet reads as its newest.
          ahead: (yield* bodiesAt(store, 99)).bodies,
        };
      }),
    );
    expect(read.at).toEqual({
      0: [],
      1: ["A1"],
      2: ["A1", "B1"],
      3: ["A2", "B1"],
      4: ["A2", "B1", "C1"],
      5: ["A2", "C1"],
      6: ["A2", "C2"],
    });
    expect(read.current).toEqual({ revision: 6, bodies: ["A2", "C2"] });
    expect(read.ahead).toEqual(["A2", "C2"]);
  });

  test("a decline takes several facts and one reason in one transaction: one Event-log entry each, no revision, on no list", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        yield* store.writeFact(T, "Approved already."); // 1
        const a = yield* save(store, "op-a", "429 at 5 a second.");
        const b = yield* save(store, "op-b", "Checkout answers 429.");
        const keep = yield* save(store, "op-keep", "Coupons are single-use.");
        const declined = yield* store.declineFacts(
          T,
          [a.id, b.id, a.id],
          "Same as the fact just approved.",
        );
        return {
          declined,
          ids: { a: a.id, b: b.id, keep: keep.id },
          revision: yield* store.factsRevision(T),
          set: yield* bodiesAt(store),
          page: yield* store.factsForTarget(T),
          pending: yield* store.pendingFactCount(T),
          events: (yield* factEvents(store)).filter(
            (event) => event.kind === "fact.declined",
          ),
          // A declined fact is gone: it cannot be approved, declined again or edited.
          again: [
            yield* reasonOf(store.approveFact(T, a.id)),
            yield* reasonOf(store.declineFacts(T, [a.id], "again")),
            yield* reasonOf(store.editFact(T, a.id, "x")),
          ],
        };
      }),
    );
    expect(read.declined.declined).toEqual([read.ids.a, read.ids.b]);
    expect(read.revision).toBe(1);
    expect(read.set.bodies).toEqual(["Approved already."]);
    expect(read.page.pending.map((fact) => fact.id)).toEqual([read.ids.keep]);
    expect(read.page.approved.map((fact) => fact.body)).toEqual([
      "Approved already.",
    ]);
    expect(read.pending).toBe(1);
    expect(
      read.events.map((event) => [
        event.subject,
        event.scope,
        event.payload["reason"],
        event.payload["body"],
      ]),
    ).toEqual([
      [
        read.ids.a,
        `${T}/operator`,
        "Same as the fact just approved.",
        "429 at 5 a second.",
      ],
      [
        read.ids.b,
        `${T}/operator`,
        "Same as the fact just approved.",
        "Checkout answers 429.",
      ],
    ]);
    expect(read.again).toEqual(["unknown", "unknown", "unknown"]);
  });

  test("a bulk decline that names one fact it cannot decline declines none, and logs nothing", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* seed(store, "att-1");
        const a = yield* save(store, "op-a", "One.");
        const b = yield* save(store, "op-b", "Two.");
        yield* store.approveFact(T, b.id);
        const mixed = yield* reasonOf(
          store.declineFacts(T, [a.id, b.id], "duplicates"),
        );
        const unknown = yield* reasonOf(
          store.declineFacts(T, [a.id, "fact_nope"], "duplicates"),
        );
        return {
          mixed,
          unknown,
          pending: (yield* store.factsForTarget(T)).pending.map((f) => f.id),
          expected: [a.id],
          declines: (yield* factEvents(store)).filter(
            (event) => event.kind === "fact.declined",
          ).length,
        };
      }),
    );
    expect(read.mixed).toBe("not_pending");
    expect(read.unknown).toBe("unknown");
    expect(read.pending).toEqual(read.expected);
    expect(read.declines).toBe(0);
  });

  test("another target's facts are its own: its id moves nothing here", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const here = yield* store.writeFact(T, "Ours.");
        const there = yield* store.writeFact("globex", "Theirs.");
        return {
          cross: [
            yield* reasonOf(store.editFact(T, there.id, "x")),
            yield* reasonOf(store.retireFact(T, there.id)),
          ],
          revisions: [here.revision, there.revision],
          ours: (yield* bodiesAt(store)).bodies,
          theirs: (yield* store.approvedFactsAt("globex")).facts.map(
            (fact) => fact.body,
          ),
        };
      }),
    );
    expect(read.cross).toEqual(["unknown", "unknown"]);
    // One revision per target.
    expect(read.revisions).toEqual([1, 1]);
    expect(read.ours).toEqual(["Ours."]);
    expect(read.theirs).toEqual(["Theirs."]);
  });
});

describe("the revision an attempt and its observations carry", () => {
  test("an attempt is stamped with the revision it was started under, and each observation copies it", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        yield* store.writeFact(T, "One."); // 1
        yield* seed(store, "att-1", { factsRevision: 1 });
        const caller: AttemptCaller = {
          _tag: "attempt",
          callerScope: `${T}/attempt/att-1`,
          targetId: T,
          intentId: "intent-1",
          attemptId: "att-1",
          harnessSessionId: "ses_att-1",
          workerId: "worker-1",
          attemptFence: 0,
        };
        // A fact approved while it runs: its stamp, and what it records, stay at 1.
        yield* store.writeFact(T, "Two."); // 2
        const observation = yield* store.recordObservation(
          caller,
          multiCaseInput(),
        );
        // One started without a stamp (before facts existed) carries none.
        yield* seed(store, "att-old", { intentId: "intent-old" });
        return {
          stamped: (yield* store.loadAttempt("att-1", T))?.facts_revision,
          unstamped: (yield* store.loadAttempt("att-old", T))?.facts_revision,
          observationId: observation.observationId,
          current: yield* store.factsRevision(T),
        };
      }),
    );
    expect(read.stamped).toBe(1);
    expect(read.unstamped).toBeNull();
    expect(read.current).toBe(2);
    const { Database } = await import("bun:sqlite");
    const db = new Database(path, { readonly: true });
    try {
      expect(
        db
          .query("SELECT id, facts_revision FROM observations")
          .all() as unknown[],
      ).toEqual([{ id: read.observationId, facts_revision: 1 }]);
    } finally {
      db.close();
    }
  });
});
