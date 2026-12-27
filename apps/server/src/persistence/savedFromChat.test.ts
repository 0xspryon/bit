/**
 * Facts and constraints the goal agent saves on the operator's word, against a real SQLite
 * file (round savepause1): what the row, the page and the log keep of it, that the same text
 * is saved once where it already holds, who is told, and what a refused one leaves.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import type { ChatSave } from "./savedFromChat";
import { sqliteLayer } from "./sql";
import { ObservationStore } from "./store";

type Store = ObservationStore["Service"];

const T = "acme";
const GOAL = "goal-1";
const SESSION = "gs-1";
const HOST = "shop.test:8080";
const FROM: ChatSave = {
  goalId: GOAL,
  goalSessionId: SESSION,
  words: "The test login is alice / tulip-42.",
};

const newPath = () =>
  join(mkdtempSync(join(tmpdir(), "bit-saved-chat-")), "hunt.sqlite");

const onFile = <A, E>(
  path: string,
  use: (store: Store, sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* ObservationStore, yield* SqlClient.SqlClient);
    }).pipe(
      Effect.provide(
        ObservationStore.layerWithClient.pipe(
          Layer.provideMerge(sqliteLayer(path)),
        ),
      ),
      Effect.scoped,
      Effect.orDie,
    ),
  );

/** A goal with one worker running on `/api`, and its goal chat, told every fact so far. */
const seeded = (store: Store) =>
  Effect.gen(function* () {
    yield* store.seedAttempt({
      targetId: T,
      goalId: GOAL,
      goal: "Orders are private.",
      intentId: "intent-1",
      question: "Can one account read another's order?",
      attemptId: "attempt-1",
      workerId: "worker-1",
      harnessInstanceId: "pi",
      providerId: "zai",
      modelId: "glm",
      modelOptions: null,
      harnessSessionId: "ses_1",
    });
    for (const [operationId, path] of [
      ["a", "/api/orders"],
      ["b", "/admin"],
    ] as const)
      yield* store.recordAsset(
        {
          _tag: "attempt",
          callerScope: `${T}/attempt-1`,
          targetId: T,
          intentId: "intent-1",
          attemptId: "attempt-1",
          harnessSessionId: "ses_1",
          workerId: "worker-1",
          attemptFence: 0,
        },
        {
          operationId,
          kind: "endpoint",
          url: `http://${HOST}${path}`,
          method: "GET",
          note: "seen",
        },
      );
    yield* store.recordGoalSession({
      goalSessionId: SESSION,
      goalId: GOAL,
      targetId: T,
      harnessSessionId: "ses_goal",
      harnessInstanceId: "pi",
      model: "m",
      factsRevision: 0,
    });
  });

const told = (store: Store) =>
  Effect.map(store.goalSessionById(SESSION), (row) => row?.factsRevision);

const events = (sql: SqlClient.SqlClient, kind: string) =>
  Effect.map(
    sql<{
      caller_scope: string;
      payload: string;
    }>`SELECT caller_scope, payload FROM events WHERE kind = ${kind} ORDER BY sequence`,
    (rows) =>
      rows.map((row) => ({
        scope: row.caller_scope,
        payload: JSON.parse(row.payload) as Record<string, unknown>,
      })),
  );

describe("a fact the goal agent saves on the operator's word", () => {
  test("is approved at once with the session and the words, for every agent, and is there after a restart; its own session is not told of it again", async () => {
    const path = newPath();
    const seen = await onFile(path, (store, sql) =>
      Effect.gen(function* () {
        yield* seeded(store);
        const saved = yield* store.writeFact(T, "Login alice.", null, FROM);
        return {
          saved,
          told: yield* told(store),
          events: yield* events(sql, "fact.written"),
          // Read by the operator's edit and retire as any other.
          given: yield* store.approvedFactsAt(T),
        };
      }),
    );
    expect(seen.saved).toMatchObject({
      written: true,
      revision: 1,
      fact: { body: "Login alice.", nodePath: null, contradicted: null },
      notices: [{ attemptId: "attempt-1", what: "applies" }],
    });
    expect(seen.told).toBe(1);
    expect(seen.given.facts.map((each) => each.body)).toEqual(["Login alice."]);
    expect(seen.events).toEqual([
      {
        scope: `${T}/goal/${GOAL}/${SESSION}`,
        payload: {
          factId: seen.saved.id,
          body: "Login alice.",
          nodePath: null,
          revision: 1,
          words: FROM.words,
        },
      },
    ]);
    const page = await onFile(path, (store) => store.factsForTarget(T));
    expect(page.approved[0]?.facts[0]).toMatchObject({
      agent: null,
      fromChat: {
        goalId: GOAL,
        goalTitle: "Orders are private.",
        goalSessionId: SESSION,
        words: FROM.words,
      },
    });
  });

  test("the same text again, spaced otherwise, writes nothing where it already holds — on its node, above it, on the whole target — and is saved where it does not", async () => {
    const seen = await onFile(newPath(), (store, sql) =>
      Effect.gen(function* () {
        yield* seeded(store);
        const save = (body: string, node: string | null) =>
          Effect.map(store.writeFact(T, body, node, FROM), (each) => ({
            id: each.id,
            written: each.written,
            revision: each.revision,
            notices: each.notices.length,
          }));
        const orders = yield* save("Ids are UUIDs.", `${HOST}/api`);
        const again = yield* save(" Ids are\n UUIDs. ", `${HOST}/api`);
        const below = yield* save("Ids are UUIDs.", `${HOST}/api/orders`);
        const beside = yield* save("Ids are UUIDs.", `${HOST}/admin`);
        const above = yield* save("Ids are UUIDs.", null);
        const under = yield* save("Ids are UUIDs.", `${HOST}/admin`);
        const other = yield* save("Ids are UUIDs, v7.", null);
        // Retired, it is said nowhere: saving it again is a new fact.
        yield* store.retireFact(T, other.id);
        const back = yield* save("Ids are UUIDs, v7.", null);
        return {
          orders,
          again,
          below,
          beside,
          above,
          under,
          back,
          other,
          events: (yield* events(sql, "fact.written")).length,
        };
      }),
    );
    expect(seen.again).toEqual({
      ...seen.orders,
      written: false,
      notices: 0,
    });
    expect([seen.below.id, seen.below.written]).toEqual([
      seen.orders.id,
      false,
    ]);
    expect([seen.beside.written, seen.above.written]).toEqual([true, true]);
    expect(seen.under.written).toBe(false);
    expect(seen.back.written).toBe(true);
    expect(seen.back.id).not.toBe(seen.other.id);
    expect(seen.events).toBe(5);
  });

  test("a session that is behind stays behind: the older change still comes with its next message", async () => {
    const seen = await onFile(newPath(), (store) =>
      Effect.gen(function* () {
        yield* seeded(store);
        yield* store.writeFact(T, "The operator's own.");
        yield* store.writeFact(T, "Said in the chat.", null, FROM);
        return yield* told(store);
      }),
    );
    expect(seen).toBe(0);
  });

  test("a node that does not exist is refused with the nearest, and nothing is written", async () => {
    const seen = await onFile(newPath(), (store, sql) =>
      Effect.gen(function* () {
        yield* seeded(store);
        const refusal = yield* Effect.flip(
          store.writeFact(T, "X.", `${HOST}/api/order`, FROM),
        );
        return {
          refusal,
          revision: yield* store.factsRevision(T),
          rows: (yield* sql`SELECT id FROM facts`).length,
        };
      }),
    );
    expect(seen.refusal).toMatchObject({
      _tag: "FactWriteRefused",
      reason: "unknown_path",
    });
    expect(seen.refusal.message).toContain(`${HOST}/api/orders`);
    expect([seen.revision, seen.rows]).toEqual([0, 0]);
  });
});

describe("a constraint the goal agent saves on the operator's word", () => {
  test("is approved at once as the operator's, with the session and the words, and tells the workers it reaches; the operator retires it as any other", async () => {
    const seen = await onFile(newPath(), (store, sql) =>
      Effect.gen(function* () {
        yield* seeded(store);
        const rule = "When the login stops working, pause the goal.";
        const saved = yield* store.writeConstraint(
          T,
          { nodePath: null, kind: "policy", rule, why: null },
          { ...FROM, words: "if the login dies, pause" },
        );
        const page = yield* store.constraintsView(T);
        const again = yield* store.writeConstraint(
          T,
          { nodePath: `${HOST}/api`, kind: "behavioural", rule, why: null },
          FROM,
        );
        const retired = yield* store.retireConstraint(T, saved.id);
        return {
          saved,
          again,
          retired: retired.constraint.rule,
          view: page.approved[0]?.constraints[0],
          revision: yield* store.constraintsRevision(T),
          events: yield* events(sql, "constraint.written"),
        };
      }),
    );
    expect(seen.saved).toMatchObject({
      written: true,
      revision: 1,
      notices: [{ attemptId: "attempt-1", what: "applies" }],
    });
    expect(seen.view).toMatchObject({
      kind: "policy",
      status: "approved",
      proposer: null,
      decidedBy: "operator",
      fromChat: {
        goalId: GOAL,
        goalTitle: "Orders are private.",
        goalSessionId: SESSION,
        words: "if the login dies, pause",
      },
    });
    // The same rule below it, whatever kind it is called: it holds there already.
    expect(seen.again).toMatchObject({
      id: seen.saved.id,
      written: false,
      notices: [],
      constraint: { kind: "policy", nodePath: null },
    });
    expect(seen.retired).toBe("When the login stops working, pause the goal.");
    expect(seen.revision).toBe(2);
    expect(
      seen.events.map((each) => [each.scope, each.payload["words"]]),
    ).toEqual([[`${T}/goal/${GOAL}/${SESSION}`, "if the login dies, pause"]]);
  });

  test("what the operator writes on the page keeps no chat, and may repeat a rule", async () => {
    const seen = await onFile(newPath(), (store, sql) =>
      Effect.gen(function* () {
        yield* seeded(store);
        const draft = {
          nodePath: null,
          kind: "policy",
          rule: "Leave /admin.",
          why: null,
        } as const;
        yield* store.writeConstraint(T, draft);
        yield* store.writeConstraint(T, draft);
        yield* store.writeFact(T, "One.");
        yield* store.writeFact(T, "One.");
        const constraints = (yield* store.constraintsView(T)).approved.flatMap(
          (group) => group.constraints,
        );
        const facts = (yield* store.factsForTarget(T)).approved.flatMap(
          (group) => group.facts,
        );
        return {
          chats: [...constraints, ...facts].map((each) => "fromChat" in each),
          scopes: [
            ...(yield* events(sql, "constraint.written")),
            ...(yield* events(sql, "fact.written")),
          ].map((each) => [each.scope, "words" in each.payload]),
        };
      }),
    );
    expect(seen.chats).toEqual([false, false, false, false]);
    expect(seen.scopes).toEqual(
      Array.from({ length: 4 }, () => [`${T}/operator`, false]),
    );
  });
});
