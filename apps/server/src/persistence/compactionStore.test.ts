/**
 * A session's compactions against a real SQLite file (findings loop PC; migration `0037`):
 * one record per `(session, compaction)` whoever reports it and however often; the count is
 * the attempt's own; a goal agent's owed mark; and the two settings an attempt is stamped
 * with when it starts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { handOffAskedAt } from "./compactionStore";
import { openStartedGoal } from "./fixtures";
import { sqliteLayer } from "./sql";
import { ObservationStore } from "./store";

type Store = ObservationStore["Service"];

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const withStore = <A, E>(
  use: (
    store: Store,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), "bit-compaction-store-"));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        return yield* use(store, sql);
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(sqliteLayer(join(directory, "hunt.sqlite"))),
          ),
        ),
      ),
    ),
  );
};

const TARGET = "shop";
const HOST = { callerScope: "host/shop", targetId: TARGET };

const start = (store: Store) =>
  openStartedGoal(store, HOST, {
    operationId: "op-g",
    goalId: "g",
    title: "Coupons are single use.",
  });

const seedRunning = (store: Store, attemptId: string, sessionId: string) =>
  Effect.gen(function* () {
    yield* store.addIntent(HOST, {
      operationId: `op-i-${attemptId}`,
      goalId: "g",
      intentId: `i-${attemptId}`,
      question: "Twice?",
      anchorObservationIds: [],
      addressesDimension: null,
    });
    yield* store.seedAttempt({
      targetId: TARGET,
      goalId: "g",
      goal: "Coupons are single use.",
      intentId: `i-${attemptId}`,
      question: "Twice?",
      attemptId,
      workerId: "w",
      harnessInstanceId: "pi",
      providerId: "openai",
      modelId: "gpt",
      modelOptions: null,
      harnessSessionId: sessionId,
    });
  });

describe("a compaction is recorded once", () => {
  test("the first record is new; the same (session, compaction) again is not, and counts nothing more", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* start(store);
        yield* seedRunning(store, "a-1", "ses-1");
        const signal = {
          sessionId: "ses-1",
          compactionId: "cmp-1",
          trigger: "auto",
          attemptId: "a-1",
        };
        const first = yield* store.recordCompaction(signal);
        // A restart, a replay, a resumed stream: the same compaction again.
        const again = yield* store.recordCompaction(signal);
        // Whoever reports it: without the attempt, under another trigger word.
        const other = yield* store.recordCompaction({
          sessionId: "ses-1",
          compactionId: "cmp-1",
          trigger: "manual",
        });
        const rows = yield* sql<{
          trigger: string;
          attempt_id: string | null;
          owed: number;
        }>`SELECT "trigger", attempt_id, owed FROM session_compactions`;
        return { first, again, other, rows };
      }),
    );
    expect(read.first).toEqual({ isNew: true, count: 1 });
    expect(read.again).toEqual({ isNew: false, count: 1 });
    expect(read.other.isNew).toBe(false);
    // The first record stands as it was written.
    expect(read.rows).toEqual([
      { trigger: "auto", attempt_id: "a-1", owed: 0 },
    ]);
  });

  test("the count is the attempt's own: a session a later attempt reopened keeps its id, and each attempt counts its compactions", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* start(store);
        yield* seedRunning(store, "a-1", "ses-1");
        const one = yield* store.recordCompaction({
          sessionId: "ses-1",
          compactionId: "cmp-1",
          trigger: "auto",
          attemptId: "a-1",
        });
        const two = yield* store.recordCompaction({
          sessionId: "ses-1",
          compactionId: "cmp-2",
          trigger: "auto",
          attemptId: "a-1",
        });
        // The same session, now working as the next attempt: one runs it at a time.
        yield* sql`UPDATE attempts SET status = 'interrupted', ended_at = 5
            WHERE id = 'a-1'`;
        yield* seedRunning(store, "a-2", "ses-1");
        const reopened = yield* store.recordCompaction({
          sessionId: "ses-1",
          compactionId: "cmp-3",
          trigger: "threshold",
          attemptId: "a-2",
        });
        const found = yield* store.compactionsOfAttempts([
          "a-1",
          "a-2",
          "a-none",
        ]);
        return {
          counts: [one.count, two.count, reopened.count],
          session: yield* store.sessionCompactionCount("ses-1"),
          first: found.get("a-1"),
          second: found.get("a-2"),
          none: found.get("a-none"),
          empty: (yield* store.compactionsOfAttempts([])).size,
        };
      }),
    );
    expect(read.counts).toEqual([1, 2, 1]);
    expect(read.session).toBe(3);
    expect(read.first?.count).toBe(2);
    expect(read.first?.at).toHaveLength(2);
    expect(read.second?.count).toBe(1);
    expect(read.none).toBeUndefined();
    expect(read.empty).toBe(0);
  });

  test("a session that is no worker's counts by session, and its owed mark is set per compaction and settled for the session", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* start(store);
        const first = yield* store.recordCompaction({
          sessionId: "ses-goal",
          compactionId: "cmp-1",
          trigger: "manual",
        });
        const second = yield* store.recordCompaction({
          sessionId: "ses-goal",
          compactionId: "cmp-2",
          trigger: "auto",
        });
        const before = yield* store.owedCompactions("ses-goal");
        yield* store.markCompactionOwed("ses-goal", "cmp-1");
        yield* store.markCompactionOwed("ses-goal", "cmp-2");
        // Another session's mark is its own.
        yield* store.recordCompaction({
          sessionId: "ses-other",
          compactionId: "cmp-1",
          trigger: "auto",
        });
        yield* store.markCompactionOwed("ses-other", "cmp-1");
        const owed = yield* store.owedCompactions("ses-goal");
        yield* store.settleOwedCompactions("ses-goal");
        return {
          counts: [first.count, second.count],
          before,
          owed,
          after: yield* store.owedCompactions("ses-goal"),
          other: yield* store.owedCompactions("ses-other"),
        };
      }),
    );
    expect(read.counts).toEqual([1, 2]);
    expect(read.before).toBe(0);
    expect(read.owed).toBe(2);
    expect(read.after).toBe(0);
    expect(read.other).toBe(1);
  });
});

describe("when a worker's hand-off request reached its session (PC fix 1, n1)", () => {
  test("a compaction owes the request until its session takes one; then none of the attempt's does, and asked is the first one from the goal's number on", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* start(store);
        yield* seedRunning(store, "a-1", "ses-1");
        for (const id of ["cmp-1", "cmp-2", "cmp-3", "cmp-4"])
          yield* store.recordCompaction({
            sessionId: "ses-1",
            compactionId: id,
            trigger: "auto",
            attemptId: "a-1",
          });
        const of = Effect.map(store.compactionsOfAttempts(["a-1"]), (found) =>
          found.get("a-1"),
        );
        // Hand off after 2. Nothing owed yet: as an attempt from before the mark reads.
        const plain = yield* of;
        // The second and third each sent a request nobody took.
        yield* store.markCompactionOwed("ses-1", "cmp-2");
        yield* store.markCompactionOwed("ses-1", "cmp-3");
        // The fourth sends one too, and the session takes that one.
        yield* store.markCompactionOwed("ses-1", "cmp-4");
        const waiting = yield* of;
        // A later attempt reopened the same session, and was asked too.
        yield* sql`UPDATE attempts SET status = 'interrupted', ended_at = 5
            WHERE id = 'a-1'`;
        yield* seedRunning(store, "a-2", "ses-1");
        yield* store.recordCompaction({
          sessionId: "ses-1",
          compactionId: "cmp-5",
          trigger: "auto",
          attemptId: "a-2",
        });
        yield* store.markCompactionOwed("ses-1", "cmp-5");
        // Another attempt's take settles nothing here.
        yield* store.settleAttemptOwed("a-other");
        const still = yield* of;
        yield* store.settleAttemptOwed("a-1");
        const taken = yield* of;
        const later = (yield* store.compactionsOfAttempts(["a-2"])).get("a-2");
        return { plain, waiting, still, taken, later };
      }),
    );
    expect(read.plain?.owed).toEqual([false, false, false, false]);
    expect(handOffAskedAt(read.plain, 2)).toBe(read.plain?.at[1] ?? -1);
    expect(read.waiting?.owed).toEqual([false, true, true, true]);
    expect(handOffAskedAt(read.waiting, 2)).toBeUndefined();
    expect(read.still?.owed).toEqual([false, true, true, true]);
    // Its session has a request: the replaced ones owe nothing either (PC fix 2, R2-9).
    expect(read.taken?.owed).toEqual([false, false, false, false]);
    // Asked since the second compaction: the one bit first asked at.
    expect(handOffAskedAt(read.taken, 2)).toBe(read.taken?.at[1] ?? -1);
    // The attempt that reopened the session still owes its own.
    expect(read.later?.owed).toEqual([true]);
    expect(handOffAskedAt(read.later, 1)).toBeUndefined();
    // Below the number, or with no number or no compactions, nothing was asked.
    expect(handOffAskedAt(read.taken, 5)).toBeUndefined();
    expect(handOffAskedAt(read.taken, null)).toBeUndefined();
    expect(handOffAskedAt(undefined, 2)).toBeUndefined();
  });
});

describe("an attempt is stamped with its goal's compaction settings when it starts", () => {
  test("a goal that says nothing is stamped on and five; a changed goal stamps what it says, and only attempts started after the change", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* start(store);
        yield* seedRunning(store, "a-1", "ses-1");
        const stored = yield* store.goalSettings("g");
        yield* store.saveGoalSettings(
          "g",
          {
            ...stored.settings,
            compaction: { resendState: false, handOffAfter: 2 },
          },
          stored.version,
        );
        yield* seedRunning(store, "a-2", "ses-2");
        const stamps = (
          row:
            | {
                compaction_resend: number | null;
                compaction_handoff_after: number | null;
              }
            | undefined,
        ) => [row?.compaction_resend, row?.compaction_handoff_after];
        return {
          before: stamps(yield* store.loadAttempt("a-1", TARGET)),
          after: stamps(yield* store.loadAttempt("a-2", TARGET)),
        };
      }),
    );
    expect(read.before).toEqual([1, 5]);
    expect(read.after).toEqual([0, 2]);
  });

  test("a goal whose stored settings predate the two fields reads the built-in ones", async () => {
    const read = await withStore((store, sql) =>
      Effect.gen(function* () {
        yield* start(store);
        // A record written before `compaction` existed: the key is not there at all.
        yield* sql`UPDATE goals SET settings = json_remove(settings, '$.compaction')
            WHERE id = 'g'`;
        yield* seedRunning(store, "a-1", "ses-1");
        const row = yield* store.loadAttempt("a-1", TARGET);
        return {
          stamps: [row?.compaction_resend, row?.compaction_handoff_after],
          settings: (yield* store.goalSettings("g")).settings.compaction,
        };
      }),
    );
    expect(read.stamps).toEqual([1, 5]);
    expect(read.settings).toEqual({ resendState: true, handOffAfter: 5 });
  });

  test("an attempt wound down for its compactions is recorded as that, once", async () => {
    const read = await withStore((store) =>
      Effect.gen(function* () {
        yield* start(store);
        yield* seedRunning(store, "a-1", "ses-1");
        yield* store.recordAttemptWindDown({
          attemptId: "a-1",
          why: "compactions",
          message: "wrap up",
        });
        // A goal's own wind-down that comes later does not replace it.
        yield* store.recordAttemptWindDown({
          attemptId: "a-1",
          why: "paused",
          message: "wrap up now",
        });
        return (yield* store.loadAttempt("a-1", TARGET))?.wind_down_why;
      }),
    );
    expect(read).toBe("compactions");
  });
});
