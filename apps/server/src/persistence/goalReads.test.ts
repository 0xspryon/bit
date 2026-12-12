/**
 * Goal links (surface tree ST4) against a real SQLite file: the `goal_reads` rows and what
 * a link refuses, that a link is one-way and direct, and that a linked goal's observations
 * reach the reader as its own do — on a node read, in `read_surface`'s counts and in the
 * observation lines — each naming its goal, with superseding judged per reader.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import {
  buildGoalBriefing,
  goalObservationReads,
} from "../briefing/goalBriefing";
import { SIDE_QUEST_RULE } from "@bit/prompts";
import { LINKED_GOAL_LINE, readableObservations } from "../briefing/readable";
import { readGoalObservation } from "../mcp/plannerTools";
import { multiCaseInput, openStartedGoal } from "./fixtures";
import { sqliteLayer } from "./sql";
import { ObservationStore, operatorScope, type AttemptCaller } from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  // Left for the system's own temp cleaning: a test file never deletes recursively here.
  directories.length = 0;
});

const newDatabasePath = () => {
  const directory = mkdtempSync(join(tmpdir(), "bit-goal-reads-"));
  directories.push(directory);
  return join(directory, "hunt.sqlite");
};

const T = "target-1";
const A = "goal-a";
const B = "goal-b";
const C = "goal-c";
const ELSEWHERE = "goal-other-target";

const INVOICE = {
  url: "http://shop.test:8080/api/v2/invoices/7",
  method: "GET",
  relation: "tested",
} as const;

/** A running attempt of `goalId`'s own intent, as its caller. */
const attempt = (store: Store, goalId: string, targetId = T) =>
  Effect.gen(function* () {
    const attemptId = `att-${goalId}`;
    const intentId = `intent-${goalId}`;
    yield* store.seedAttempt({
      targetId,
      goalId,
      goal: `Title of ${goalId}`,
      intentId,
      question: `Question of ${goalId}?`,
      attemptId,
      workerId: "worker-1",
      harnessInstanceId: "pi",
      providerId: "openai",
      modelId: "gpt-5.6-luna",
      modelOptions: null,
      harnessSessionId: `ses_${attemptId}`,
    });
    return {
      _tag: "attempt",
      callerScope: `${targetId}/${attemptId}`,
      targetId,
      intentId,
      attemptId,
      harnessSessionId: `ses_${attemptId}`,
      workerId: "worker-1",
      attemptFence: 0,
    } satisfies AttemptCaller;
  });

let operation = 0;
/** One observation of the invoice under the fixture's claim and actors. */
const observe = (store: Store, by: AttemptCaller, resultLine: string) =>
  Effect.map(
    store.recordObservation(
      by,
      multiCaseInput({
        operationId: `op-${String((operation += 1))}`,
        outcome: "negative",
        resultLine,
        assets: [INVOICE],
      }),
    ),
    (recorded) => recorded.observationId,
  );

const withStore = <A, E>(
  use: (
    store: Store,
  ) => Effect.Effect<A, E, SqlClient.SqlClient | ObservationStore>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        return yield* use(store);
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(newDatabasePath())),
          ),
        ),
      ),
    ),
  );

const reasonOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.result(effect), (result) =>
    result._tag === "Success"
      ? "ok"
      : ((result.failure as { reason?: string }).reason ?? "failed"),
  );

describe("a goal's links", () => {
  test("same target, one-way, never twice, never to itself; unlinking one that is not there is refused; each is logged", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* attempt(store, A);
        yield* attempt(store, B);
        yield* attempt(store, C);
        yield* attempt(store, ELSEWHERE, "target-2");
        const refusals = {
          self: yield* reasonOf(store.linkGoalRead(T, B, B)),
          otherTarget: yield* reasonOf(store.linkGoalRead(T, B, ELSEWHERE)),
          unknownSource: yield* reasonOf(store.linkGoalRead(T, B, "goal-x")),
          unknownReader: yield* reasonOf(store.linkGoalRead(T, "goal-x", A)),
          readerElsewhere: yield* reasonOf(store.linkGoalRead(T, ELSEWHERE, A)),
        };
        yield* store.linkGoalRead(T, B, A);
        const duplicate = yield* reasonOf(store.linkGoalRead(T, B, A));
        // A reads C: B does not read C through A.
        yield* store.linkGoalRead(T, A, C);
        const views = {
          a: yield* store.goalReads(T, A),
          b: yield* store.goalReads(T, B),
          elsewhere: yield* store.goalReads(T, ELSEWHERE),
        };
        const readable = {
          a: yield* store.readableGoals(A),
          b: yield* store.readableGoals(B),
          c: yield* store.readableGoals(C),
        };
        const notLinked = yield* reasonOf(store.unlinkGoalRead(T, B, C));
        yield* store.unlinkGoalRead(T, B, A);
        return {
          refusals,
          duplicate,
          views,
          readable,
          notLinked,
          after: yield* store.readableGoals(B),
          events: (yield* store.eventsAfter(0))
            .filter((event) => event.kind.startsWith("goal.reads."))
            .map((event) => [event.kind, event.subjectId, event.payload]),
        };
      }),
    );
    expect(read.refusals).toEqual({
      self: "self",
      otherTarget: "other_target",
      unknownSource: "other_target",
      unknownReader: "unknown_goal",
      readerElsewhere: "unknown_goal",
    });
    expect(read.duplicate).toBe("duplicate");
    const ids = (list: readonly { readonly goalId: string }[]) =>
      list.map((each) => each.goalId);
    expect(ids(read.views.b?.readsFrom ?? [])).toEqual([A]);
    expect(ids(read.views.b?.readBy ?? [])).toEqual([]);
    expect(ids(read.views.b?.others ?? []).sort()).toEqual([C]);
    expect(ids(read.views.a?.readsFrom ?? [])).toEqual([C]);
    expect(ids(read.views.a?.readBy ?? [])).toEqual([B]);
    expect(read.views.a?.readsFrom[0]).toMatchObject({
      title: `Title of ${C}`,
    });
    expect(read.views.elsewhere).toBeUndefined();
    expect(read.readable).toEqual({ a: [A, C], b: [B, A], c: [C] });
    expect(read.notLinked).toBe("not_linked");
    expect(read.after).toEqual([B]);
    expect(read.events).toEqual([
      ["goal.reads.linked", B, { readerGoalId: B, sourceGoalId: A }],
      ["goal.reads.linked", A, { readerGoalId: A, sourceGoalId: C }],
      ["goal.reads.unlinked", B, { readerGoalId: B, sourceGoalId: A }],
    ]);
  });
});

describe("what a reader reads", () => {
  test("B, which reads A, has A's observations on its node reads, in its counts and in its lines, each naming A; superseding is per reader; an unlink takes them away at the next read", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const a = yield* attempt(store, A);
        const b = yield* attempt(store, B);
        const fromA = yield* observe(store, a, "A saw a 403.");
        yield* store.linkGoalRead(T, B, A);
        // The same claim on the same asset under the same actors, later, in B.
        const fromB = yield* observe(store, b, "B saw a 403 too.");
        const deepest = (goalId: string) =>
          Effect.map(store.surfaceStructure(goalId), (lines) =>
            lines.filter((line) => line.observations > 0),
          );
        const node = (yield* deepest(B))[0]?.path ?? "";
        const rowsOn = (goalId: string) =>
          Effect.map(
            store.nodeObservations({ goalId, path: node, ancestors: false }),
            (got) => got.rows.map((row) => row.observationId),
          );
        const lines = (goalId: string) =>
          Effect.map(goalObservationReads(store, goalId), (map) =>
            Object.fromEntries(
              [...map].map(([observationId, read]) => [
                observationId,
                read.line,
              ]),
            ),
          );
        const result = {
          fromA,
          fromB,
          counts: {
            a: (yield* deepest(A)).map((line) => line.observations),
            b: (yield* deepest(B)).map((line) => line.observations),
          },
          rows: { a: yield* rowsOn(A), b: yield* rowsOn(B) },
          lines: { a: yield* lines(A), b: yield* lines(B) },
          goalOf: [...(yield* readableObservations(store, B)).goalOf.entries()],
        };
        yield* store.unlinkGoalRead(T, B, A);
        return {
          ...result,
          afterUnlink: {
            rows: yield* rowsOn(B),
            lines: Object.keys(yield* lines(B)),
          },
        };
      }),
    );
    expect(read.counts).toEqual({ a: [1], b: [2] });
    expect(read.rows.a).toEqual([read.fromA]);
    expect(read.rows.b.sort()).toEqual([read.fromA, read.fromB].sort());
    // A's own set holds nothing of B's: its observation is current there.
    expect(Object.keys(read.lines.a)).toEqual([read.fromA]);
    expect(read.lines.a[read.fromA]).not.toContain("superseded");
    expect(read.lines.a[read.fromA]).not.toContain("goal ");
    // In B's, A's observation names its goal and is superseded by B's.
    expect(read.lines.b[read.fromA]).toContain(`${read.fromA} · goal ${A} ·`);
    expect(read.lines.b[read.fromA]).toContain(`superseded by ${read.fromB}`);
    expect(read.lines.b[read.fromB]).not.toContain("goal ");
    expect(read.lines.b[read.fromB]).not.toContain("superseded");
    expect(read.goalOf).toEqual([[read.fromA, A]]);
    expect(read.afterUnlink).toEqual({
      rows: [read.fromB],
      lines: [read.fromB],
    });
  });
});

describe("what a reader is told is untested (surface tree ST4 fix 1, RV-M1)", () => {
  test("an endpoint a linked goal tested is not untested for the reader, whose briefing lists the hint once the linked goal has an observation", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const host = { callerScope: operatorScope(T), targetId: T };
        yield* store.addScopeEntry(host, {
          effect: "in",
          kind: "host",
          value: "shop.test",
          source: "operator",
        });
        // Opened by name first: a briefing needs the goal row a bare seed does not write.
        for (const goalId of [A, B])
          yield* openStartedGoal(store, host, {
            operationId: `open-${goalId}`,
            goalId,
            title: `Title of ${goalId}`,
          });
        const a = yield* attempt(store, A);
        yield* attempt(store, B);
        for (const path of ["/api/v2/invoices/7", "/api/v2/refunds"])
          yield* store.recordAsset(a, {
            operationId: `asset-${path}`,
            kind: "endpoint",
            url: `http://shop.test:8080${path}`,
            method: "GET",
            note: "from the route table",
          });
        yield* observe(store, a, "A saw a 403.");
        const before = yield* buildGoalBriefing(B);
        yield* store.linkGoalRead(T, B, A);
        const after = yield* buildGoalBriefing(B);
        return {
          before: before.briefing.untestedEndpoints,
          after: after.briefing.untestedEndpoints,
        };
      }),
    );
    // Alone, B has no observation, so no hint.
    expect(read.before).toBeUndefined();
    expect(read.after?.inScope).toBe(2);
    expect(read.after?.shown.map((each) => each.identity)).toEqual([
      "GET http://shop.test:8080/api/v2/refunds",
    ]);
  });
});

describe("what is new to a reader (surface tree ST4 fix 1, RV-L4: the review's mutant r6)", () => {
  test("a linked goal's observation recorded since the reader's last round was briefed is new in the reader's briefing — the one the goal agent's get_goal_briefing serves — and one recorded before it is not", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const host = { callerScope: operatorScope(T), targetId: T };
        for (const goalId of [A, B])
          yield* openStartedGoal(store, host, {
            operationId: `open-${goalId}`,
            goalId,
            title: `Title of ${goalId}`,
          });
        const a = yield* attempt(store, A);
        yield* store.linkGoalRead(T, B, A);
        const before = yield* observe(store, a, "A saw a 403.");
        yield* store.openRound(host, {
          goalId: B,
          roundId: "round-b-1",
          budget: 1,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
          briefedAt: { sequence: yield* store.currentSequence, at: Date.now() },
        });
        yield* store.settleRound("round-b-1", "settled", {
          _tag: "supervisor",
        });
        const since = yield* observe(store, a, "A saw a 401 later.");
        const briefing = yield* buildGoalBriefing(B);
        const entry = (id: string) =>
          briefing.briefing.index.find((each) => each.observationId === id);
        return {
          before: [entry(before)?.goalId, entry(before)?.isNew],
          since: [entry(since)?.goalId, entry(since)?.isNew],
          line: briefing.rendered
            .split("\n")
            .find((line) => line.startsWith(`- ${since} `)),
          rendered: briefing.rendered,
          ownOnly: (yield* buildGoalBriefing(A)).rendered,
        };
      }),
    );
    expect(read.before).toEqual([A, false]);
    expect(read.since).toEqual([A, true]);
    expect(read.line).toMatch(/ · new$/u);
    // What "goal <id>" means is said once, under the heading, where such a line is
    // (ST4b, RV2-N1); a briefing with none says nothing of it.
    // The side-quest rule follows it, beside what the goal reads (findings loop F8b).
    expect(read.rendered).toContain(
      `## Observations (2)\n\n${LINKED_GOAL_LINE}\n\n${SIDE_QUEST_RULE}\n\n- `,
    );
    expect(read.ownOnly).not.toContain(LINKED_GOAL_LINE);
    expect(read.ownOnly).not.toContain(SIDE_QUEST_RULE);
  });

  test("the what-changed count is the index's · new marks: it counts a linked goal's new observation, and the source's own count does not take the reader's (ST4b, RV2-L2)", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const host = { callerScope: operatorScope(T), targetId: T };
        for (const goalId of [A, B])
          yield* openStartedGoal(store, host, {
            operationId: `open-${goalId}`,
            goalId,
            title: `Title of ${goalId}`,
          });
        const a = yield* attempt(store, A);
        const b = yield* attempt(store, B);
        yield* store.linkGoalRead(T, B, A);
        const theirs = yield* observe(store, a, "A saw a 403.");
        const own = yield* observe(store, b, "B saw a 404.");
        const briefing = yield* buildGoalBriefing(B);
        const reader = yield* store.whatChangedSince(B);
        const source = yield* store.whatChangedSince(A);
        return {
          theirs,
          own,
          reader: reader.observations.map((each) => each.observationId),
          source: source.observations.map((each) => each.observationId),
          marked: briefing.briefing.index
            .filter((entry) => entry.isNew)
            .map((entry) => entry.observationId),
        };
      }),
    );
    expect(read.reader).toEqual([read.theirs, read.own]);
    expect([...read.marked].sort()).toEqual([...read.reader].sort());
    expect(read.source).toEqual([read.theirs]);
  });
});

describe("what a refused link says (surface tree ST4 fix 1, RV-L2 and RV-N4)", () => {
  test("an unlink of a goal not read names it by its title; a goal that has ended cannot be linked to read another, and nothing is written", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* attempt(store, A);
        yield* attempt(store, B);
        const notLinked = yield* Effect.flip(store.unlinkGoalRead(T, B, A));
        yield* sql`UPDATE goals SET status = 'completed_met' WHERE id = ${B}`;
        const ended = yield* Effect.flip(store.linkGoalRead(T, B, A));
        return {
          notLinked: [
            notLinked._tag,
            (notLinked as { detail?: string }).detail,
          ],
          ended: [
            (ended as { reason?: string }).reason,
            (ended as { detail?: string }).detail,
          ],
          readable: yield* store.readableGoals(B),
        };
      }),
    );
    expect(read.notLinked).toEqual([
      "GoalLinkWriteRefused",
      `this goal does not read “Title of ${A}”. Nothing changed`,
    ]);
    expect(read.ended).toEqual([
      "reader_ended",
      `“Title of ${B}” has ended, so it reads nothing more: there is nothing to link. Nothing changed`,
    ]);
    expect(read.readable).toEqual([B]);
  });
});

describe("an anchor on a linked goal's observation after an unlink (surface tree ST4 fix 1, RV-N4)", () => {
  test("the reader's intent keeps it and its briefing still names it; read_observation now refuses it as it does any other goal's; nothing errors", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        const host = { callerScope: operatorScope(T), targetId: T };
        for (const goalId of [A, B])
          yield* openStartedGoal(store, host, {
            operationId: `open-${goalId}`,
            goalId,
            title: `Title of ${goalId}`,
          });
        const a = yield* attempt(store, A);
        const fromA = yield* observe(store, a, "A saw a 403.");
        yield* store.linkGoalRead(T, B, A);
        yield* store.addIntent(host, {
          operationId: "op-anchored",
          intentId: "intent-anchored",
          goalId: B,
          question: "Does B's case hold where A's did?",
          anchorObservationIds: [fromA],
          addressesDimension: null,
        });
        const linked = yield* readGoalObservation(store, B, fromA);
        yield* store.unlinkGoalRead(T, B, A);
        const briefing = yield* buildGoalBriefing(B);
        return {
          fromA,
          linked: linked?.goal_id,
          unlinked: yield* readGoalObservation(store, B, fromA),
          anchors: (yield* store.intentsForGoal(B)).find(
            (intent) => intent.intentId === "intent-anchored",
          )?.anchoredTo,
          named: briefing.rendered.includes(`anchored to: ${fromA}`),
        };
      }),
    );
    expect(read.linked).toBe(A);
    expect(read.unlinked).toBeUndefined();
    expect(read.anchors).toEqual([read.fromA]);
    expect(read.named).toBe(true);
  });
});
