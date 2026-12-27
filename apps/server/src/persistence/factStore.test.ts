/**
 * A target's facts against a real SQLite file (findings loop F2): every statement of
 * `factStore.ts`, every transition, which of them move the revision, the set of an old
 * revision rebuilt, and the revision an attempt and its observations are stamped with.
 *
 * No agent saves a fact of its own (surface tree ST3b-2); what the goal agent saves on the
 * operator's word is `savedFromChat.test.ts`. What an agent saved before that is
 * seeded here as rows, the only way such a fact can still exist.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FactsView } from "@bit/contracts";
import { Effect } from "effect";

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

/**
 * A fact as an agent saved it while agents saved facts, written as rows: `approved` (with
 * its history and the revision it took), or left in a state nothing writes any more.
 */
const seedAgentFact = async (
  path: string,
  fact: {
    readonly id: string;
    readonly status: "approved" | "pending" | "declined";
    readonly body: string;
    readonly savedBody?: string;
    readonly revision?: number;
  },
) => {
  const { Database } = await import("bun:sqlite");
  const db = new Database(path);
  try {
    db.query(
      `INSERT INTO facts (id, target_id, body, status, created_by, agent_role,
         caller_scope, operation_id, goal_id, intent_id, attempt_id, harness_session_id,
         harness_instance_id, why, saved_body, decline_reason, created_at, decided_at)
       VALUES (?, ?, ?, ?, 'agent', 'worker', ?, 'op-1', 'goal-1', 'intent-1', 'att-1',
         'ses_att-1', 'pi-main', 'why op-1', ?, ?, 100, ?)`,
    ).run(
      fact.id,
      T,
      fact.body,
      fact.status,
      `${T}/attempt/att-1`,
      fact.savedBody ?? null,
      fact.status === "declined" ? "Not kept." : null,
      fact.status === "pending" ? null : 200,
    );
    if (fact.revision !== undefined) {
      db.query(
        `INSERT INTO fact_revisions (target_id, revision) VALUES (?, ?)
           ON CONFLICT (target_id) DO UPDATE SET revision = excluded.revision`,
      ).run(T, fact.revision);
      db.query(
        `INSERT INTO fact_history (fact_id, revision, body, at) VALUES (?, ?, ?, 200)`,
      ).run(fact.id, fact.revision, fact.body);
    }
  } finally {
    db.close();
  }
};

/** The page's facts, group by group. */
const listed = (page: FactsView) =>
  page.approved.flatMap((group) => group.facts);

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
  test("a new target has none: revision 0, nothing approved", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.all({
        revision: store.factsRevision(T),
        set: store.approvedFactsAt(T),
        page: store.factsForTarget(T),
      }),
    );
    expect(read).toEqual({
      revision: 0,
      set: { revision: 0, facts: [] },
      page: { targetId: T, revision: 0, approved: [], nodePaths: [] },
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
    expect(listed(read.page).map((fact) => fact.body)).toEqual([
      "Do not touch password reset.",
      "Two test accounts: alice, bob.",
    ]);
    expect(listed(read.page)[0]).toMatchObject({
      agent: null,
      why: null,
      source: null,
      approvedWithEdits: false,
      editedAt: null,
    });
    expect(listed(read.page)[0]?.approvedAt).not.toBeNull();
    expect(read.events.map((event) => [event.kind, event.scope])).toEqual([
      ["fact.written", `${T}/operator`],
      ["fact.written", `${T}/operator`],
    ]);
    expect(read.events[1]?.payload["revision"]).toBe(2);
  });

  test("a fact an agent saved and the operator approved before agents stopped saving them stays: who saved it, and it is edited and retired like any other", async () => {
    const path = newDatabasePath();
    await onStore(path, (store) => seed(store, "att-1"));
    await seedAgentFact(path, {
      id: "fact_agent",
      status: "approved",
      body: "The tenant is the X-Org header.",
      savedBody: "tenant = X-Org",
      revision: 1,
    });
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const page = yield* store.factsForTarget(T);
        const edited = yield* store.editFact(
          T,
          "fact_agent",
          "The tenant is the X-Org header, not the path.",
        );
        return {
          page,
          edited: edited.revision,
          set: yield* bodiesAt(store),
          retired: (yield* store.retireFact(T, "fact_agent")).revision,
          after: listed(yield* store.factsForTarget(T)),
        };
      }),
    );
    expect(listed(read.page)).toHaveLength(1);
    expect(listed(read.page)[0]).toMatchObject({
      id: "fact_agent",
      body: "The tenant is the X-Org header.",
      agent: {
        role: "worker",
        goalId: "goal-1",
        goalTitle: "Account isolation",
        intentId: "intent-1",
        attemptId: "att-1",
        attemptNumber: 1,
        workerNumber: 2,
        harness: "pi-main",
        harnessSessionId: "ses_att-1",
      },
      why: "why op-1",
      approvedAt: 200,
      approvedWithEdits: true,
    });
    expect(read.edited).toBe(2);
    expect(read.set).toEqual({
      revision: 2,
      bodies: ["The tenant is the X-Org header, not the path."],
    });
    expect(read.retired).toBe(3);
    expect(read.after).toEqual([]);
  });

  test("a row left pending or declined from then is on no list, in no agent's set, and nothing moves it", async () => {
    const path = newDatabasePath();
    await onStore(path, (store) => seed(store, "att-1"));
    await seedAgentFact(path, {
      id: "fact_pending",
      status: "pending",
      body: "Nobody decided this one.",
    });
    await seedAgentFact(path, {
      id: "fact_declined",
      status: "declined",
      body: "Declined long ago.",
    });
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        return {
          page: yield* store.factsForTarget(T),
          set: yield* bodiesAt(store),
          moves: [
            yield* reasonOf(store.editFact(T, "fact_pending", "x")),
            yield* reasonOf(store.retireFact(T, "fact_pending")),
            yield* reasonOf(store.editFact(T, "fact_declined", "x")),
            yield* reasonOf(store.retireFact(T, "fact_declined")),
          ],
          events: yield* factEvents(store),
        };
      }),
    );
    expect(read.page).toEqual({
      targetId: T,
      revision: 0,
      approved: [],
      nodePaths: [],
    });
    expect(read.set).toEqual({ revision: 0, bodies: [] });
    expect(read.moves).toEqual([
      "not_approved",
      "not_approved",
      "unknown",
      "unknown",
    ]);
    expect(read.events).toEqual([]);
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
    expect(listed(read.page).map((fact) => fact.body)).toEqual([
      "The limit is 20 a second.",
    ]);
    expect(listed(read.page)[0]?.editedAt).not.toBeNull();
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
    expect(read.again).toEqual(["unknown", "unknown"]);
    expect(read.final).toBe(4);
  });

  test("the approved set of any revision is rebuilt from the history", async () => {
    const path = newDatabasePath();
    const read = await onStore(path, (store) =>
      Effect.gen(function* () {
        const a = yield* store.writeFact(T, "A1"); // 1
        const b = yield* store.writeFact(T, "B1"); // 2
        yield* store.editFact(T, a.id, "A2"); // 3
        const c = yield* store.writeFact(T, "C1"); // 4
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
