/**
 * Facts on nodes (surface tree ST4) against a real SQLite file: where a fact reaches, who is
 * told of each change, the Facts page's groups, `read_facts`, the goal agent's scope filter,
 * the contradicted mark a disagreeing check puts on a fact and what clears it, and the
 * tree's rules for facts (never pruned under one, a merge moves them, a split leaves them).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GivenFact } from "@bit/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { factsInScope, type FactChange } from "./factStore";
import { multiCaseInput } from "./fixtures";
import { attemptEndOf } from "../run/workerChain";
import { sqliteLayer } from "./sql";
import { ObservationStore, operatorScope, type AttemptCaller } from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  // Left for the system's own temp cleaning: a test file never deletes recursively here.
  directories.length = 0;
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-fact-nodes-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const T = "target-1";
const HOST = "shop.test:8080";
const BASE = `http://${HOST}`;
const GOAL = "goal-1";
const OPERATOR = { callerScope: operatorScope(T), targetId: T };

const caller = (
  attemptId = "attempt-1",
  intentId = "intent-1",
): AttemptCaller => ({
  _tag: "attempt",
  callerScope: `${T}/${attemptId}`,
  targetId: T,
  intentId,
  attemptId,
  harnessSessionId: `ses_${attemptId}`,
  workerId: "worker-1",
  attemptFence: 0,
});

const seed = (
  store: Store,
  attemptId: string,
  intentId: string,
  factsRevision?: number,
) =>
  store.seedAttempt({
    targetId: T,
    goalId: GOAL,
    goal: "Orders are private.",
    intentId,
    question: `Question of ${intentId}?`,
    attemptId,
    workerId: "worker-1",
    harnessInstanceId: "pi",
    providerId: "openai",
    modelId: "gpt-5.6-luna",
    modelOptions: null,
    harnessSessionId: `ses_${attemptId}`,
    ...(factsRevision === undefined ? {} : { factsRevision }),
  });

/** A store on a fresh file with one running attempt, and the file's own client. */
const withSeeded = <A, E>(
  use: (
    store: Store,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        yield* seed(store, "attempt-1", "intent-1");
        return yield* use(store, sql);
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(newDatabasePath())),
          ),
        ),
      ),
    ),
  );

/** The refusal's reason, or "ok". */
const reasonOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.result(effect), (result) =>
    result._tag === "Success"
      ? "ok"
      : ((result.failure as { reason?: string }).reason ?? "failed"),
  );

let operation = 0;
const nextOperation = () => {
  operation += 1;
  return `op-${String(operation)}`;
};

const endpoint = (store: Store, method: string, path: string) =>
  store.recordAsset(caller(), {
    operationId: nextOperation(),
    kind: "endpoint",
    url: `${BASE}${path}`,
    method,
    note: "found while testing",
  });

/** The three endpoints most tests stand on: two under /api/users, one under /admin. */
const tree = (store: Store) =>
  Effect.gen(function* () {
    yield* endpoint(store, "GET", "/api/users/list");
    yield* endpoint(store, "DELETE", "/api/users/purge");
    yield* endpoint(store, "GET", "/admin/panel");
  });

/** Makes an intent name exactly these nodes, by path. */
const name = (
  store: Store,
  sql: SqlClient.SqlClient,
  intentId: string,
  paths: readonly string[],
) =>
  Effect.gen(function* () {
    yield* sql`DELETE FROM intent_nodes WHERE intent_id = ${intentId}`;
    for (const [position, path] of paths.entries()) {
      const node = yield* store.resolveSurfacePath(T, path);
      yield* sql`INSERT INTO intent_nodes (intent_id, node_id, position)
        VALUES (${intentId}, ${node.nodeId}, ${position})`;
    }
  });

const line = (fact: GivenFact) => `${fact.nodePath ?? "*"} | ${fact.body}`;

const told = (change: FactChange) =>
  change.notices.map((each) => `${each.attemptId} ${each.what}`);

const paths = (store: Store) =>
  Effect.map(store.surfaceTree(T), (nodes) => nodes.map((node) => node.path));

describe("where a fact reaches", () => {
  test("an intent is given the facts on its nodes' chains and on the whole target, each once, and counts those below; read_facts reads the same", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        yield* store.writeFact(
          T,
          "On the list node.",
          `${HOST}/api/users/list`,
        );
        yield* store.writeFact(T, "On users.", `${HOST}/api/users`);
        yield* store.writeFact(T, "On the host.", HOST);
        yield* store.writeFact(T, "On admin.", `${HOST}/admin`);
        yield* store.writeFact(T, "On the whole target.");
        const forNodes = (nodes: readonly string[]) =>
          Effect.gen(function* () {
            yield* name(store, sql, "intent-1", nodes);
            const got = yield* store.factsForIntent(T, "intent-1");
            return { given: got.given.map(line), below: got.below };
          });
        const readAt = (path?: string) =>
          Effect.map(store.readFacts(T, path), (got) => ({
            node: got.node,
            applying: got.applying.map(line),
            below: got.below.map(line),
          }));
        return {
          host: yield* forNodes([HOST]),
          users: yield* forNodes([`${HOST}/api/users`]),
          // A sibling of /api/users: the users facts are not its.
          admin: yield* forNodes([`${HOST}/admin`]),
          both: yield* forNodes([
            `${HOST}/api/users/list`,
            `${HOST}/api/users`,
          ]),
          none: yield* forNodes([]),
          readUsers: yield* readAt(`${HOST}/api/users`),
          readAll: yield* readAt(),
          readUnknown: yield* Effect.result(
            store.readFacts(T, `${HOST}/api/user`),
          ),
        };
      }),
    );
    expect(read.host).toEqual({
      given: ["* | On the whole target.", `${HOST} | On the host.`],
      below: 3,
    });
    expect(read.users).toEqual({
      given: [
        "* | On the whole target.",
        `${HOST} | On the host.`,
        `${HOST}/api/users | On users.`,
      ],
      below: 1,
    });
    expect(read.admin).toEqual({
      given: [
        "* | On the whole target.",
        `${HOST} | On the host.`,
        `${HOST}/admin | On admin.`,
      ],
      below: 0,
    });
    expect(read.both.given).toHaveLength(4);
    expect(read.both.below).toBe(0);
    expect(read.none).toEqual({
      given: ["* | On the whole target."],
      below: 0,
    });
    expect(read.readUsers).toEqual({
      node: `${HOST}/api/users`,
      applying: read.users.given,
      below: [`${HOST}/api/users/list | On the list node.`],
    });
    expect(read.readAll.node).toBeNull();
    expect(read.readAll.applying).toEqual([
      "* | On the whole target.",
      `${HOST} | On the host.`,
      `${HOST}/admin | On admin.`,
      `${HOST}/api/users | On users.`,
      `${HOST}/api/users/list | On the list node.`,
    ]);
    expect(read.readUnknown).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "SurfaceRefused", reason: "unknown_path" },
    });
  });

  test("the Facts page groups the approved set by node in tree order, the whole target first, and lists every node path", async () => {
    const page = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* tree(store);
        yield* store.writeFact(T, "Users one.", `${HOST}/api/users`);
        yield* store.writeFact(T, "Whole one.");
        yield* store.writeFact(T, "Admin one.", `${HOST}/admin`);
        yield* store.writeFact(T, "Users two.", `${HOST}/api/users`);
        return yield* store.factsForTarget(T);
      }),
    );
    expect(
      page.approved.map((group) => [
        group.nodePath,
        group.facts.map((fact) => fact.body),
      ]),
    ).toEqual([
      [null, ["Whole one."]],
      [`${HOST}/admin`, ["Admin one."]],
      // Newest first within a node.
      [`${HOST}/api/users`, ["Users two.", "Users one."]],
    ]);
    expect(page.nodePaths).toContain(HOST);
    expect(page.nodePaths).toContain(`${HOST}/api/users/list`);
    expect(page.revision).toBe(4);
  });

  test("a path that names no node is refused on a write and a move, with the nearest, and nothing changes", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* tree(store);
        const fact = yield* store.writeFact(T, "Somewhere.", HOST);
        const written = yield* Effect.result(
          store.writeFact(T, "Nowhere.", `${HOST}/api/user`),
        );
        const moved = yield* Effect.result(
          store.moveFact(T, fact.id, `${HOST}/api/user`),
        );
        return {
          written: written._tag === "Failure" ? written.failure : undefined,
          moved: moved._tag === "Failure" ? moved.failure : undefined,
          revision: yield* store.factsRevision(T),
        };
      }),
    );
    expect(read.written).toMatchObject({
      _tag: "FactWriteRefused",
      reason: "unknown_path",
    });
    expect(
      (read.written as { nearest?: readonly string[] } | undefined)?.nearest,
    ).toContain(`${HOST}/api/users`);
    expect(read.moved).toMatchObject({ reason: "unknown_path" });
    expect(read.revision).toBe(1);
  });
});

describe("who is told of a fact's change", () => {
  test("a write and a move where it now reaches, a retirement and a move where it no longer does, an edit and Keep as is where the words or the mark changed", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        // attempt-1 on the host, attempt-2 on /api/users, attempt-3 on /admin, and one that
        // has ended.
        yield* seed(store, "attempt-2", "intent-2");
        yield* seed(store, "attempt-3", "intent-3");
        yield* seed(store, "attempt-4", "intent-4");
        yield* name(store, sql, "intent-1", [HOST]);
        yield* name(store, sql, "intent-2", [`${HOST}/api/users`]);
        yield* name(store, sql, "intent-3", [`${HOST}/admin`]);
        yield* name(store, sql, "intent-4", [`${HOST}/api/users`]);
        yield* sql`UPDATE attempts SET status = 'completed' WHERE id = 'attempt-4'`;
        const written = yield* store.writeFact(
          T,
          "Users are numbered.",
          `${HOST}/api/users`,
        );
        const same = yield* store.editFact(
          T,
          written.id,
          "Users are numbered.",
        );
        const edited = yield* store.editFact(
          T,
          written.id,
          "Users are numbered from 1.",
        );
        const sameNode = yield* store.moveFact(
          T,
          written.id,
          `${HOST}/api/users`,
        );
        const lifted = yield* store.moveFact(T, written.id, HOST);
        const whole = yield* store.moveFact(T, written.id, null);
        const sunk = yield* store.moveFact(T, written.id, `${HOST}/admin`);
        const notMarked = yield* reasonOf(store.keepFact(T, written.id));
        const retired = yield* store.retireFact(T, written.id);
        const twice = yield* reasonOf(store.retireFact(T, written.id));
        return {
          written: [written.revision, told(written)],
          same: [same.revision, told(same)],
          edited: [edited.revision, told(edited)],
          sameNode: [sameNode.revision, told(sameNode)],
          lifted: [lifted.revision, told(lifted), lifted.fact.nodePath],
          whole: [whole.revision, told(whole), whole.fact.nodePath],
          sunk: [sunk.revision, told(sunk)],
          notMarked,
          retired: [retired.revision, told(retired)],
          twice,
          events: (yield* store.eventsAfter(0))
            .filter((event) => event.kind.startsWith("fact."))
            .map((event) => event.kind),
        };
      }),
    );
    expect(read.written).toEqual([1, ["attempt-2 applies"]]);
    expect(read.same).toEqual([1, []]);
    expect(read.edited).toEqual([2, ["attempt-2 changed"]]);
    expect(read.sameNode).toEqual([2, []]);
    // Moved to the host: the host-anchored worker is told once, and so is the one on
    // /admin; the one on /api/users already had it.
    expect(read.lifted).toEqual([
      3,
      ["attempt-1 applies", "attempt-3 applies"],
      HOST,
    ]);
    expect(read.whole).toEqual([4, [], null]);
    expect(read.sunk).toEqual([5, ["attempt-1 lifted", "attempt-2 lifted"]]);
    expect(read.notMarked).toBe("not_contradicted");
    expect(read.retired).toEqual([6, ["attempt-3 lifted"]]);
    expect(read.twice).toBe("unknown");
    expect(read.events).toEqual([
      "fact.written",
      "fact.edited",
      "fact.moved",
      "fact.moved",
      "fact.moved",
      "fact.retired",
    ]);
  });

  test("a revision's set is rebuilt with each fact where it sat then", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* tree(store);
        const fact = yield* store.writeFact(T, "Here.", `${HOST}/admin`); // 1
        yield* store.moveFact(T, fact.id, HOST); // 2
        yield* store.editFact(T, fact.id, "There."); // 3
        const at = (revision: number) =>
          Effect.map(store.approvedFactsAt(T, revision), (set) =>
            set.facts.map(line),
          );
        return [yield* at(1), yield* at(2), yield* at(3)];
      }),
    );
    expect(read).toEqual([
      [`${HOST}/admin | Here.`],
      [`${HOST} | Here.`],
      [`${HOST} | There.`],
    ]);
  });
});

describe("the goal agent's facts", () => {
  const fact = (nodePath: string | null): GivenFact => ({
    id: `fact_${nodePath ?? "whole"}`,
    body: "x",
    nodePath,
    contradicted: null,
  });
  const entry = (effect: "in" | "out", value: string) => ({
    entryId: `e-${value}`,
    targetId: T,
    effect,
    kind: "host" as const,
    value,
    source: "operator" as const,
    note: null,
    createdAt: 1,
  });

  test("all but those on a host the scope rules out; with nothing in scope, all", () => {
    const facts = [
      fact(null),
      fact(`${HOST}/api`),
      fact("GET cdn.other.test/x"),
      fact("127.0.0.1:4950/login"),
    ];
    const ids = (kept: readonly GivenFact[]) => kept.map((each) => each.id);
    expect(ids(factsInScope(facts, { entries: [], hostLabels: [] }))).toEqual(
      ids(facts),
    );
    expect(
      ids(
        factsInScope(facts, {
          entries: [entry("in", "shop.test"), entry("in", "127.0.0.1")],
          hostLabels: [],
        }),
      ),
    ).toEqual(["fact_whole", `fact_${HOST}/api`, "fact_127.0.0.1:4950/login"]);
  });
});

describe("the contradicted mark", () => {
  /**
   * A fact-check intent of the goal naming the fact, with its own running attempt — started
   * after the intent names the fact, as a round's intent is, and told the target's facts
   * revision as it starts, as the supervisor tells a fresh attempt (`facts_revision`, which
   * the mark reads the checked words at: ST4b, RV2-L1).
   */
  const check = (
    store: Store,
    sql: SqlClient.SqlClient,
    intentId: string,
    factId: string | undefined,
    nodes: readonly string[],
  ) =>
    Effect.gen(function* () {
      const attemptId = `att-${intentId}`;
      yield* sql`INSERT INTO intents (id, goal_id, target_id, question, created_at,
            kind, statement, fact_id)
          VALUES (${intentId}, ${GOAL}, ${T}, ${`Question of ${intentId}?`}, 1,
                  'fact_check', 'The statement.', ${factId ?? null})`;
      yield* seed(store, attemptId, intentId, yield* store.factsRevision(T));
      yield* name(store, sql, intentId, nodes);
      return caller(attemptId, intentId);
    });

  /** The fact's own row: its mark, whatever its status. */
  const markOf = (sql: SqlClient.SqlClient, factId: string) =>
    Effect.map(
      sql<{
        contradicted_by: string | null;
      }>`SELECT contradicted_by FROM facts WHERE id = ${factId}`,
      (rows) => rows[0]?.contradicted_by ?? null,
    );

  const end = (
    store: Store,
    by: AttemptCaller,
    verdict: "positive" | "negative" | "inconclusive",
    reason: string,
  ) =>
    store.recordAttemptEnd(by, {
      operationId: nextOperation(),
      verdict,
      factCheckResult: verdict === "positive" ? "confirmed" : "not_confirmed",
      ...(verdict === "inconclusive"
        ? { inconclusiveReason: "rate_limited" as const }
        : {}),
      reason,
      handoffSummary: "What was tried.",
    });

  test("a refused check's mark is taken back, once, and only its own; a mark the operator cleared is gone already", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        const fact = yield* store.writeFact(T, "Users are numbered.");
        const first = yield* check(store, sql, "check-1", fact.id, [HOST]);
        yield* end(store, first, "negative", "I can't help with that part.");
        const other = yield* check(store, sql, "check-2", undefined, [HOST]);
        const marked = yield* markOf(sql, fact.id);
        const notOurs = yield* store.withdrawContradiction(T, other.attemptId);
        const still = yield* markOf(sql, fact.id);
        const back = yield* store.withdrawContradiction(T, first.attemptId);
        const gone = yield* markOf(sql, fact.id);
        const again = yield* store.withdrawContradiction(T, first.attemptId);
        return {
          marks: [marked, still, gone],
          back: back?.id === fact.id,
          nothing: [notOurs, again],
        };
      }),
    );
    expect(read).toEqual({
      marks: ["att-check-1", "att-check-1", null],
      back: true,
      nothing: [undefined, undefined],
    });
  });

  test("a negative not-confirmed end marks the fact it names with the attempt and a one-line reason; the mark travels with the fact; an agreeing check does not clear it; an edit or Keep as is does", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        yield* name(store, sql, "intent-1", [`${HOST}/api/users`]);
        const fact = yield* store.writeFact(
          T,
          "Users are numbered.",
          `${HOST}/api/users`,
        );
        const other = yield* store.writeFact(T, "Unrelated.");
        // An inconclusive check could not decide: no mark.
        const unsure = yield* check(store, sql, "check-1", fact.id, [HOST]);
        yield* end(store, unsure, "inconclusive", "Rate limited.");
        const afterUnsure = yield* store.factsRevision(T);
        // One that names no fact marks nothing.
        const plain = yield* check(store, sql, "check-2", undefined, [HOST]);
        yield* end(store, plain, "negative", "Not so.");
        const disagree = yield* check(store, sql, "check-3", fact.id, [HOST]);
        yield* end(
          store,
          disagree,
          "negative",
          "User 7 is\n  named by a UUID,   not a number.",
        );
        const marked = yield* store.factsForIntent(T, "intent-1");
        const change = yield* store.contradictionBy(T, disagree.attemptId);
        const none = yield* store.contradictionBy(T, plain.attemptId);
        const page = yield* store.factsForTarget(T);
        const agree = yield* check(store, sql, "check-4", fact.id, [HOST]);
        yield* store.recordObservation(
          agree,
          multiCaseInput({
            operationId: nextOperation(),
            outcome: "positive",
            requests: [{ caidoId: "5012", kind: "sent" }],
          }),
        );
        const agreed = yield* Effect.result(
          end(store, agree, "positive", "It held."),
        );
        const stillMarked = (yield* store.factsForIntent(T, "intent-1")).given
          .filter((each) => each.id === fact.id)
          .map((each) => each.contradicted?.attemptId ?? null);
        const kept = yield* store.keepFact(T, fact.id);
        const keptAgain = yield* reasonOf(store.keepFact(T, fact.id));
        const again = yield* check(store, sql, "check-5", fact.id, [HOST]);
        yield* end(store, again, "negative", "Still not so.");
        const edited = yield* store.editFact(T, fact.id, "Users are UUIDs.");
        return {
          afterUnsure,
          fact: fact.id,
          other: other.id,
          given: marked.given.map((each) => [each.id, each.contradicted]),
          change: change === undefined ? undefined : [change.id, told(change)],
          none,
          pageMark: page.approved
            .flatMap((group) => group.facts)
            .find((each) => each.id === fact.id)?.contradicted,
          agreed: agreed._tag,
          stillMarked,
          kept: [kept.fact.contradicted, told(kept)],
          keptAgain,
          edited: edited.fact.contradicted,
          events: (yield* store.eventsAfter(0))
            .filter((event) => event.kind.startsWith("fact."))
            .map((event) => event.kind),
        };
      }),
    );
    expect(read.afterUnsure).toBe(2);
    expect(read.given).toEqual([
      [read.other, null],
      [
        read.fact,
        {
          attemptId: "att-check-3",
          reason: "User 7 is named by a UUID, not a number.",
        },
      ],
    ]);
    // Told to the worker on /api/users; the check that disagreed is ending and is not told.
    expect(read.change).toEqual([read.fact, ["attempt-1 changed"]]);
    expect(read.none).toBeUndefined();
    expect(read.pageMark).toMatchObject({
      attemptId: "att-check-3",
      intentId: "check-3",
      goalId: GOAL,
      goalTitle: "Orders are private.",
      reason: "User 7 is named by a UUID, not a number.",
    });
    expect(read.agreed).toBe("Success");
    expect(read.stillMarked).toEqual(["att-check-3"]);
    expect(read.kept).toEqual([null, ["attempt-1 changed"]]);
    expect(read.keptAgain).toBe("not_contradicted");
    expect(read.edited).toBeNull();
    expect(read.events).toEqual([
      "fact.written",
      "fact.written",
      "fact.contradicted",
      "fact.kept",
      "fact.contradicted",
      "fact.edited",
    ]);
  });

  test("a check marks only the words it checked: one the operator edited while it ran is not marked, and its end says it disagreed with an earlier version (ST4 fix 1, RV-M2)", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        const fact = yield* store.writeFact(
          T,
          "Users are numbered 1..9.",
          `${HOST}/api/users`,
        );
        const stale = yield* check(store, sql, "check-stale", fact.id, [HOST]);
        const startedAt = (yield* store.loadAttempt(stale.attemptId, T))
          ?.facts_revision;
        yield* store.editFact(T, fact.id, "Users are UUIDs.");
        const revisionBefore = yield* store.factsRevision(T);
        yield* end(store, stale, "negative", "User 7 exists; ids run past 9.");
        const row = yield* store.loadAttempt(stale.attemptId, T);
        return {
          startedAt,
          mark: yield* markOf(sql, fact.id),
          revisionMoved: (yield* store.factsRevision(T)) !== revisionBefore,
          change: yield* store.contradictionBy(T, stale.attemptId),
          page: (yield* store.factsForTarget(T)).approved
            .flatMap((group) => group.facts)
            .find((each) => each.id === fact.id),
          outdated: row?.end_outdated_fact_id,
          end: row === undefined ? undefined : attemptEndOf(row),
          verdict: row?.end_verdict,
          events: (yield* store.eventsAfter(0))
            .filter((event) => event.kind.startsWith("fact."))
            .map((event) => event.kind),
          fact: fact.id,
        };
      }),
    );
    // The facts revision it was told: the fact's write.
    expect(read.startedAt).toBe(1);
    expect(read.mark).toBeNull();
    expect(read.revisionMoved).toBe(false);
    expect(read.change).toBeUndefined();
    expect(read.page?.body).toBe("Users are UUIDs.");
    expect(read.page?.contradicted).toBeNull();
    expect(read.events).toEqual(["fact.written", "fact.edited"]);
    // The end stands as the worker gave it, and says what it disagreed with.
    expect(read.verdict).toBe("negative");
    expect(read.outdated).toBe(read.fact);
    expect(read.end?.outdatedFactId).toBe(read.fact);
  });

  test("a check started after an edit checks the edited words, and marks them (ST4b, RV2-L5: the review's mutant v2)", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        const fact = yield* store.writeFact(
          T,
          "Users are numbered 1..9.",
          `${HOST}/api/users`,
        );
        // Edited twice before the check is told the facts: it checks the newest words.
        yield* store.editFact(T, fact.id, "Users are numbered 1..99.");
        yield* store.editFact(T, fact.id, "Users are UUIDs.");
        const later = yield* check(store, sql, "check-later", fact.id, [HOST]);
        yield* end(store, later, "negative", "User 7 is a number.");
        const row = yield* store.loadAttempt(later.attemptId, T);
        return {
          told: row?.facts_revision,
          mark: yield* markOf(sql, fact.id),
          outdated: row?.end_outdated_fact_id,
        };
      }),
    );
    expect(read.told).toBe(3);
    expect(read.mark).toBe("att-check-later");
    expect(read.outdated).toBeNull();
  });

  test("a check carried on in another attempt checks the words its predecessor was told: an edit between the two starts is not marked (ST4b, RV2-L1; the review's mutant v1)", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        const fact = yield* store.writeFact(
          T,
          "Users are numbered 1..9.",
          `${HOST}/api/users`,
        );
        const first = yield* check(store, sql, "check-carried", fact.id, [
          HOST,
        ]);
        const told = (yield* store.loadAttempt(first.attemptId, T))
          ?.facts_revision;
        // The process is lost; the operator corrects the fact; a replacement carries the
        // check on with its predecessor's premises, as the supervisor opens one.
        yield* sql`UPDATE attempts SET status = 'uncertain', ended_at = 5
          WHERE id = ${first.attemptId}`;
        yield* store.editFact(T, fact.id, "Users are UUIDs.");
        yield* store.openReplacementAttempt({
          replacesAttemptId: first.attemptId,
          targetId: T,
          intentId: first.intentId,
          attemptId: "att-check-carried-2",
          workerId: "worker-1",
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-luna",
          modelOptions: null,
          harnessSessionId: "ses_att-check-carried-2",
          ...(told === null || told === undefined
            ? {}
            : { factsRevision: told }),
        });
        const second = caller("att-check-carried-2", first.intentId);
        yield* end(store, second, "negative", "User 7 exists; ids run past 9.");
        // A Resume in the same chain worker, told its predecessor's revision, the same.
        const resumed = yield* check(store, sql, "check-resumed", fact.id, [
          HOST,
        ]);
        yield* sql`UPDATE attempts SET status = 'interrupted', ended_at = 6
          WHERE id = ${resumed.attemptId}`;
        const toldResumed = (yield* store.loadAttempt(resumed.attemptId, T))
          ?.facts_revision;
        yield* store.editFact(T, fact.id, "Users are UUIDs, version 4.");
        yield* seed(
          store,
          "att-check-resumed-2",
          resumed.intentId,
          toldResumed ?? undefined,
        );
        yield* end(
          store,
          caller("att-check-resumed-2", resumed.intentId),
          "negative",
          "Still a number.",
        );
        return {
          told,
          mark: yield* markOf(sql, fact.id),
          outdated: [
            (yield* store.loadAttempt("att-check-carried-2", T))
              ?.end_outdated_fact_id,
            (yield* store.loadAttempt("att-check-resumed-2", T))
              ?.end_outdated_fact_id,
          ],
          fact: fact.id,
        };
      }),
    );
    expect(read.told).toBe(1);
    expect(read.mark).toBeNull();
    expect(read.outdated).toEqual([read.fact, read.fact]);
  });

  test("a change that is not to its words — another fact edited, the fact moved or kept — does not stop a check marking it (ST4 fix 1, RV-M2)", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        const fact = yield* store.writeFact(
          T,
          "Users are numbered.",
          `${HOST}/api/users`,
        );
        const other = yield* store.writeFact(T, "Unrelated.");
        const running = yield* check(store, sql, "check-moved", fact.id, [
          HOST,
        ]);
        yield* store.editFact(T, other.id, "Still unrelated.");
        yield* store.moveFact(T, fact.id, HOST);
        yield* end(store, running, "negative", "User 7 is a UUID.");
        const row = yield* store.loadAttempt(running.attemptId, T);
        return {
          mark: yield* markOf(sql, fact.id),
          outdated: row?.end_outdated_fact_id,
          end: row === undefined ? undefined : attemptEndOf(row),
        };
      }),
    );
    expect(read.mark).toBe("att-check-moved");
    expect(read.outdated).toBeNull();
    expect(read.end?.outdatedFactId).toBeUndefined();
  });

  test("a check that ends disagreeing with a fact the operator retired while it ran marks nothing (ST4 fix 1, RV-L4: the review's mutant r3)", async () => {
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        yield* tree(store);
        const fact = yield* store.writeFact(T, "Users are numbered.");
        const running = yield* check(store, sql, "check-retired", fact.id, [
          HOST,
        ]);
        yield* store.retireFact(T, fact.id);
        yield* end(store, running, "negative", "User 7 is a UUID.");
        return {
          mark: yield* markOf(sql, fact.id),
          events: (yield* store.eventsAfter(0))
            .filter((event) => event.kind.startsWith("fact."))
            .map((event) => event.kind),
        };
      }),
    );
    expect(read.mark).toBeNull();
    expect(read.events).toEqual(["fact.written", "fact.retired"]);
  });

  test("a fact-check intent names only an approved fact of the target", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        const fact = yield* store.writeFact(T, "Kept.");
        const gone = yield* store.writeFact(T, "Gone.");
        yield* store.retireFact(T, gone.id);
        const add = (intentId: string, factId?: string) =>
          reasonOf(
            store.addIntent(OPERATOR, {
              operationId: nextOperation(),
              goalId: GOAL,
              intentId,
              question: "Is it so?",
              anchorObservationIds: [],
              addressesDimension: null,
              kind: "fact_check",
              statement: "It is so.",
              ...(factId === undefined ? {} : { factId }),
            }),
          );
        return {
          approved: yield* add("check-a", fact.id),
          retired: yield* add("check-b", gone.id),
          unknown: yield* add("check-c", "fact_nope"),
          none: yield* add("check-d"),
        };
      }),
    );
    // The host's path refuses it as invalid; a round's says `fact` (plannerTools.test.ts).
    expect(read).toEqual({
      approved: "ok",
      retired: "invalid",
      unknown: "invalid",
      none: "ok",
    });
  });
});

describe("the tree keeps its facts", () => {
  const TEMPLATE = `${HOST}/orders/{id}`;
  const orders = (store: Store) =>
    Effect.gen(function* () {
      yield* endpoint(store, "GET", "/orders/101");
      yield* endpoint(store, "GET", "/orders/102");
    });

  test("a node that holds an approved fact is not pruned when its last asset leaves; retiring or moving the fact lets it go", async () => {
    const each: Record<string, unknown> = {};
    for (const how of ["none", "retire", "move"] as const)
      each[how] = await withSeeded((store) =>
        Effect.gen(function* () {
          yield* orders(store);
          const fact = yield* store.writeFact(T, `Held for ${how}.`, TEMPLATE);
          yield* store.splitSurfaceTemplate(T, {
            path: TEMPLATE,
            segments: ["101", "102"],
          });
          const held = (yield* paths(store)).includes(TEMPLATE);
          if (how === "retire") yield* store.retireFact(T, fact.id);
          if (how === "move")
            yield* store.moveFact(T, fact.id, `${HOST}/orders/101`);
          return {
            held,
            after: (yield* paths(store)).includes(TEMPLATE),
            facts: (yield* store.readFacts(T)).applying.map(line),
          };
        }),
      );
    expect(each).toEqual({
      none: {
        held: true,
        after: true,
        facts: [`${TEMPLATE} | Held for none.`],
      },
      retire: { held: true, after: false, facts: [] },
      move: {
        held: true,
        after: false,
        facts: [`${HOST}/orders/101 | Held for move.`],
      },
    });
  });

  test("a merge moves a fact to the node that survives, with no revision and nobody to tell", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/shops/north/stock");
        yield* endpoint(store, "GET", "/shops/south/stock");
        yield* store.writeFact(T, "North is shared.", `${HOST}/shops/north`);
        yield* store.writeFact(
          T,
          "South stock is live.",
          `${HOST}/shops/south/stock`,
        );
        const revision = yield* store.factsRevision(T);
        yield* store.mergeSurfaceNodes(T, {
          paths: [`${HOST}/shops/north`, `${HOST}/shops/south`],
          name: "shop",
        });
        return {
          facts: (yield* store.readFacts(T)).applying.map(line),
          // The old revisions are rebuilt on the tree as it stands: the place was renamed.
          first: (yield* store.approvedFactsAt(T, 1)).facts.map(line),
          revision: [revision, yield* store.factsRevision(T)],
          paths: yield* paths(store),
        };
      }),
    );
    expect(read.facts).toEqual([
      `${HOST}/shops/{shop} | North is shared.`,
      `${HOST}/shops/{shop}/stock | South stock is live.`,
    ]);
    expect(read.first).toEqual([`${HOST}/shops/{shop} | North is shared.`]);
    expect(read.revision).toEqual([2, 2]);
    expect(read.paths).not.toContain(`${HOST}/shops/north`);
  });

  test("a split leaves a fact below the template where it is, with its node", async () => {
    const read = await withSeeded((store) =>
      Effect.gen(function* () {
        yield* endpoint(store, "GET", "/orders/101/items");
        yield* endpoint(store, "GET", "/orders/102/items");
        yield* store.writeFact(T, "Items are read-only.", `${TEMPLATE}/items`);
        yield* store.splitSurfaceTemplate(T, {
          path: TEMPLATE,
          segments: ["101", "102"],
        });
        return {
          paths: yield* paths(store),
          facts: (yield* store.readFacts(T)).applying.map(line),
        };
      }),
    );
    expect(read.facts).toEqual([`${TEMPLATE}/items | Items are read-only.`]);
    expect(read.paths).toContain(`${TEMPLATE}/items`);
    expect(read.paths).toContain(`${HOST}/orders/101/items`);
  });

  test("an endpoint declared a gRPC method takes its facts to the method: a new revision, the running attempts newly reached told, and the old node pruned", async () => {
    const GET = "/acme.v1.Orders/Get";
    const asGrpc = (store: Store, method: string) =>
      store.recordAsset(caller(), {
        operationId: nextOperation(),
        kind: "endpoint",
        url: `${BASE}${GET}`,
        method,
        note: "found while testing",
        operation: { protocol: "grpc", key: GET },
      });
    const read = await withSeeded((store, sql) =>
      Effect.gen(function* () {
        // The method reached with GET is declared already: a second running attempt names it.
        yield* asGrpc(store, "GET");
        const method = (yield* paths(store)).find((path) =>
          path.endsWith(`grpc:${GET}`),
        );
        yield* seed(store, "attempt-2", "intent-2");
        yield* name(store, sql, "intent-2", [method ?? ""]);
        // POST is a plain endpoint so far, with a fact on its node.
        yield* endpoint(store, "POST", GET);
        const operationPath = `POST ${HOST}${GET}`;
        yield* name(store, sql, "intent-1", [operationPath]);
        const fact = yield* store.writeFact(
          T,
          "Get takes an id.",
          operationPath,
        );
        const revision = yield* store.factsRevision(T);
        const declared = yield* asGrpc(store, "POST");
        const changes = (
          declared as {
            readonly treeChanges?: readonly (
              { readonly constraint: unknown } | FactChange
            )[];
          }
        ).treeChanges;
        return {
          method,
          fact: fact.id,
          revision: [revision, yield* store.factsRevision(T)],
          changes: (changes ?? []).flatMap((each) =>
            "fact" in each
              ? [
                  `${each.id} r${String(each.revision)} @${each.fact.nodePath ?? "*"} ${told(each).join(",")}`,
                ]
              : [],
          ),
          given: [
            (yield* store.factsForIntent(T, "intent-1")).given.map(
              (each) => each.id,
            ),
            (yield* store.factsForIntent(T, "intent-2")).given.map(
              (each) => each.id,
            ),
          ],
          // The revision before the move rebuilt where the fact sat then: on no node now.
          before: (yield* store.approvedFactsAt(T, revision)).facts.map(
            (each) => each.nodePath,
          ),
          paths: yield* paths(store),
        };
      }),
    );
    expect(read.revision).toEqual([1, 2]);
    // Only the attempt it reaches and did not before is told: the one whose intent moved
    // with it keeps it.
    expect(read.changes).toEqual([
      `${read.fact} r2 @${read.method ?? ""} attempt-2 applies`,
    ]);
    expect(read.given).toEqual([[read.fact], [read.fact]]);
    expect(read.before).toHaveLength(1);
    expect(read.paths).not.toContain(`POST ${HOST}${GET}`);
  });
});
