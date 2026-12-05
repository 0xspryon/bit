/**
 * The three list reads on the real store, while workers record between pages (ST4b fix 1).
 *
 * - **RV-M1:** an entry that arrives between two pages is listed once, on a later page —
 *   `list_open_questions`, `list_observations` and `list_intents` alike. The questions read
 *   paged newest first, and a question raised between pages sorted ahead of the cursor and
 *   was never listed (ST4b review 1's reproduction, kept here as a test).
 * - **RV-L2:** `list_observations` pages after an observation id; a made-up cursor is
 *   refused rather than skipping what it guessed past.
 * - **RV-L4:** a page is never empty while entries remain (an entry over a page's size is
 *   listed alone, cut, saying so: RV-N2), an empty page answers the cursor it was given, and
 *   a worker's neighbours list those on its intent's nodes first.
 * - **RV-N4:** a `limit` over 100 is refused.
 *
 * Three goals' observations are interleaved, so that sequences are not positions.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { workerTask } from "../agent/taskContent";
import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import { sqliteLayer } from "../persistence/sql";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { goalIntentList } from "./goalTools";
import {
  LIST_PAGE_MAX_CHARS,
  listPagingLines,
  pageArgs,
  unknownCursorRefusal,
} from "./paging";
import {
  listReadableObservations,
  openQuestionList,
  plannerIntentList,
} from "./plannerTools";

/** Claude Code's inline limit for a tool answer (`R0`, agent-sdk 0.3.310). */
const CLAUDE_CODE_INLINE_MAX = 50_000;

const directories: string[] = [];
afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined)
      rmSync(directory, { recursive: true, force: true });
  }
});

const TARGET = "target-1";
const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET };

type Store = ObservationStore["Service"];

const run = <A, E>(
  body: Effect.Effect<A, E, ObservationStore | SqlClient.SqlClient>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        for (const goalId of ["A", "B", "C"])
          yield* openStartedGoal(store, HOST, {
            operationId: `open-${goalId}`,
            goalId,
            title: `Goal ${goalId}.`,
          });
        return yield* body;
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(
              sqliteLayer(
                join(
                  (() => {
                    const directory = mkdtempSync(
                      join(tmpdir(), "bit-paging-"),
                    );
                    directories.push(directory);
                    return directory;
                  })(),
                  "hunt.sqlite",
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );

/** An intent of `goalId` with a running attempt, which records `each` observations. */
const seed = (
  store: Store,
  goalId: string,
  intentId: string,
  each: number,
  interpretation?: string,
) =>
  Effect.gen(function* () {
    yield* store.seedAttempt({
      targetId: TARGET,
      goalId,
      goal: `Goal ${goalId}.`,
      intentId,
      question: `Does ${intentId} hold?`,
      attemptId: `attempt-${intentId}`,
      workerId: "worker-1",
      harnessInstanceId: "claude-code",
      providerId: "anthropic",
      modelId: "claude-haiku-4-5",
      modelOptions: null,
      harnessSessionId: `ses_attempt-${intentId}`,
    });
    const caller: AttemptCaller = {
      _tag: "attempt",
      callerScope: `${TARGET}/attempt-${intentId}`,
      targetId: TARGET,
      intentId,
      attemptId: `attempt-${intentId}`,
      harnessSessionId: `ses_attempt-${intentId}`,
      workerId: "worker-1",
      attemptFence: 0,
    };
    for (let j = 0; j < each; j += 1)
      yield* store.recordObservation(
        caller,
        multiCaseInput({
          operationId: `op-${intentId}-${String(j)}`,
          testedClaim: `Claim ${intentId}-${String(j)} holds.`,
          outcome: "negative",
          resultLine: `Result ${intentId}-${String(j)}.`,
          interpretation:
            interpretation ?? `Interpretation ${intentId}-${String(j)}.`,
          limitations: ["one"],
          untestedDimensions: [
            `Dimension A of ${intentId}-${String(j)}`,
            `Dimension B of ${intentId}-${String(j)}`,
          ],
          assets: [
            {
              url: `http://shop.test:8080/items/${intentId}`,
              method: "GET",
              relation: "tested",
            },
          ],
        }),
      );
  });

/** Every page of a read from the first, the entries in the order the pages gave them. */
const pageThrough = <P, E>(
  first: Effect.Effect<P | undefined, E>,
  next: (page: P) => Effect.Effect<P | undefined, E> | undefined,
  between: (step: number) => Effect.Effect<unknown, E> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const pages: P[] = [];
    let read: Effect.Effect<P | undefined, E> | undefined = first;
    while (read !== undefined) {
      const page: P | undefined = yield* read;
      if (page === undefined) throw new Error("a page was refused");
      pages.push(page);
      yield* between(pages.length);
      read = next(page);
      if (pages.length > 200) throw new Error("paging never ended");
    }
    return pages;
  });

const onceEach = (ids: readonly string[]) =>
  ids.filter((id, at) => ids.indexOf(id) !== at);

describe("an entry that arrives between two pages is listed once, on a later page (ST4b fix 1, RV-M1)", () => {
  test("list_open_questions: a question raised between pages is listed — oldest first, as the questions were raised", async () => {
    const read = await run(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        for (let i = 0; i < 15; i += 1) {
          yield* seed(store, "A", `a${String(i)}`, 1);
          yield* seed(store, "C", `c${String(i)}`, 1);
        }
        const pages = yield* pageThrough(
          openQuestionList(store, "A", { limit: 10 }),
          (page) =>
            page.next === null
              ? undefined
              : openQuestionList(store, "A", {
                  after: page.cursor ?? "",
                  limit: 10,
                }),
          // A worker records an observation raising two questions after the first page.
          (step) => (step === 1 ? seed(store, "A", "a-new", 1) : Effect.void),
        );
        const now = yield* openQuestionList(store, "A", { limit: 100 });
        return { pages, now };
      }),
    );
    const seen = read.pages.flatMap((page) =>
      page.questions.map((question) => question.address),
    );
    const all = read.now?.questions.map((question) => question.address) ?? [];
    expect(all.length).toBe(32);
    expect(onceEach(seen)).toEqual([]);
    expect([...seen].sort()).toEqual([...all].sort());
    // Oldest first: the first page opens with the first observation's two questions, in
    // their order, and the new ones come last.
    const first = read.pages[0]?.questions ?? [];
    expect(first[0]?.dimension).toBe("Dimension A of a0-0");
    expect(first[1]?.dimension).toBe("Dimension B of a0-0");
    expect(
      read.pages
        .at(-1)
        ?.questions.slice(-2)
        .map((question) => question.dimension),
    ).toEqual(["Dimension A of a-new-0", "Dimension B of a-new-0"]);
    expect(read.pages.at(-1)?.remaining).toBe(0);
    expect(read.pages[0]?.next).toBe(
      `20 more questions are not in this answer, all newer than the ones here (this read lists the oldest first): call list_open_questions(after: "${String(read.pages[0]?.cursor)}", limit: 10) for the next page.`,
    );
  }, 60_000);

  test("list_observations: observations recorded between pages, in this goal and another, are listed once and only this goal's", async () => {
    const read = await run(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        for (let i = 0; i < 12; i += 1) {
          yield* seed(store, "A", `a${String(i)}`, 2);
          yield* seed(store, "C", `c${String(i)}`, 1);
        }
        const pages = yield* pageThrough(
          listReadableObservations(store, "A", { limit: 10 }),
          (page) =>
            page.remaining === 0
              ? undefined
              : listReadableObservations(store, "A", {
                  after: page.cursor ?? "",
                  limit: 10,
                }),
          (step) =>
            step === 1
              ? Effect.andThen(
                  seed(store, "A", "a-new", 2),
                  seed(store, "C", "c-new", 1),
                )
              : Effect.void,
        );
        const now = yield* listReadableObservations(store, "A", {
          limit: 100,
        });
        return { pages, now };
      }),
    );
    const seen = read.pages.flatMap((page) =>
      page.observations.map((observation) => observation.observation_id),
    );
    const all =
      read.now?.observations.map((observation) => observation.observation_id) ??
      [];
    expect(all.length).toBe(26);
    expect(onceEach(seen)).toEqual([]);
    expect(seen).toEqual(all);
    expect(read.pages.at(-1)?.remaining).toBe(0);
    expect(read.pages.at(-1)?.next).toBeNull();
    // The cursor is the last listed observation's id, and the next call names it.
    const first = read.pages[0];
    expect(first?.cursor).toBe(
      first?.observations.at(-1)?.observation_id ?? "",
    );
    expect(first?.next).toBe(
      `14 more observations are not in this answer, all newer than the ones here (this read lists the oldest first): call list_observations(after: "${String(first?.cursor)}", limit: 10) for the next page.`,
    );
  }, 60_000);

  test("list_intents, the planner's and the goal agent's: an intent created between pages is listed once", async () => {
    const read = await run(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        for (let i = 0; i < 25; i += 1) {
          yield* seed(store, "A", `a${String(i).padStart(2, "0")}`, 0);
          yield* seed(store, "C", `c${String(i).padStart(2, "0")}`, 0);
        }
        const reopen = sql`UPDATE intents SET status = 'open', claimed_by_attempt_id = NULL`;
        yield* sql`UPDATE attempts SET status = 'succeeded', ended_at = 10`;
        yield* reopen;
        const created = (name: string) =>
          Effect.andThen(seed(store, "A", name, 0), reopen);
        const planner = yield* pageThrough(
          plannerIntentList(store, "A", false, { limit: 10 }),
          (page) =>
            page.next === null
              ? undefined
              : plannerIntentList(store, "A", false, {
                  after: page.cursor ?? "",
                  limit: 10,
                }),
          (step) => (step === 1 ? created("a-new-1") : Effect.void),
        );
        const goalAgent = yield* pageThrough(
          goalIntentList(store, "A", { limit: 10 }),
          (page) =>
            page.next === null
              ? undefined
              : goalIntentList(store, "A", {
                  after: page.cursor ?? "",
                  limit: 10,
                }),
          (step) => (step === 1 ? created("a-new-2") : Effect.void),
        );
        return { planner, goalAgent };
      }),
    );
    const planner = read.planner.flatMap((page) =>
      page.intents.map((intent) => intent.intent_id),
    );
    const goalAgent = read.goalAgent.flatMap((page) =>
      page.intents.map((intent) => intent.intent_id),
    );
    expect(onceEach(planner)).toEqual([]);
    expect(planner.length).toBe(26);
    expect(planner.at(-1)).toBe("a-new-1");
    expect(onceEach(goalAgent)).toEqual([]);
    expect(goalAgent.length).toBe(27);
    expect(goalAgent.at(-1)).toBe("a-new-2");
    expect(planner.every((id) => id.startsWith("a"))).toBe(true);
  }, 60_000);
});

describe("list_observations' cursor is an observation id (ST4b fix 1, RV-L2, RV-L4)", () => {
  test("an empty page answers the cursor it was given, and a later read from it lists only what was recorded since", async () => {
    const read = await run(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        yield* seed(store, "A", "a0", 3);
        yield* seed(store, "C", "c0", 2);
        const whole = yield* listReadableObservations(store, "A");
        const at = whole?.cursor ?? "";
        const empty = yield* listReadableObservations(store, "A", {
          after: at,
        });
        yield* seed(store, "C", "c1", 1);
        yield* seed(store, "A", "a1", 1);
        const since = yield* listReadableObservations(store, "A", {
          after: at,
        });
        const none = yield* listReadableObservations(store, "B");
        return { whole, at, empty, since, none };
      }),
    );
    expect(read.whole?.returned).toBe(3);
    expect(read.empty?.returned).toBe(0);
    expect(read.empty?.remaining).toBe(0);
    expect(read.empty?.next).toBeNull();
    expect(read.empty?.cursor).toBe(read.at);
    expect(read.empty?.total).toBe(3);
    expect(read.since?.observations.map((each) => each.result_line)).toEqual([
      "Result a1-0.",
    ]);
    expect(read.since?.cursor).not.toBe(read.at);
    // A goal with none: nothing listed and nothing sent, so no cursor.
    expect(read.none?.returned).toBe(0);
    expect(read.none?.cursor).toBeNull();
  }, 60_000);

  test("a cursor that is no observation this goal reads — made up, a sequence, another goal's — is refused, not read past", async () => {
    const read = await run(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        yield* seed(store, "A", "a0", 2);
        yield* seed(store, "C", "c0", 1);
        const others = yield* listReadableObservations(store, "C");
        return {
          madeUp: yield* listReadableObservations(store, "A", {
            after: "obs_made_up",
          }),
          sequence: yield* listReadableObservations(store, "A", {
            after: "211",
          }),
          otherGoals: yield* listReadableObservations(store, "A", {
            after: others?.cursor ?? "",
          }),
        };
      }),
    );
    expect(read.madeUp).toBeUndefined();
    expect(read.sequence).toBeUndefined();
    expect(read.otherGoals).toBeUndefined();
  }, 60_000);
});

describe("a page is never empty while an entry remains (ST4b fix 1, RV-L4, RV-N2)", () => {
  test("an observation too long for a page is listed alone, cut, saying where it is whole; paging goes on past it", async () => {
    const read = await run(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        yield* seed(store, "A", "a0", 3);
        yield* seed(store, "A", "huge", 1, "x".repeat(70_000));
        yield* seed(store, "A", "a1", 3);
        return yield* pageThrough(
          listReadableObservations(store, "A"),
          (page) =>
            page.remaining === 0
              ? undefined
              : listReadableObservations(store, "A", {
                  after: page.cursor ?? "",
                }),
        );
      }),
    );
    expect(read.map((page) => page.returned)).toEqual([3, 1, 3]);
    const cut = read[1];
    const huge = cut?.observations[0];
    expect(JSON.stringify(cut).length).toBeLessThan(CLAUDE_CODE_INLINE_MAX);
    expect(JSON.stringify(huge).length).toBeLessThanOrEqual(
      LIST_PAGE_MAX_CHARS,
    );
    expect(huge?.interpretation).toEndWith(
      ` … [70000 characters, cut here because this entry is too long for one page: read_observation("${String(huge?.observation_id)}") reads it whole.]`,
    );
    expect(huge?.interpretation.startsWith("xxxx")).toBe(true);
    // Its short fields are whole.
    expect(huge?.result_line).toBe("Result huge-0.");
    expect(read.flatMap((page) => page.observations).length).toBe(7);
    expect(read.at(-1)?.remaining).toBe(0);
  }, 60_000);
});

describe("limit (ST4b fix 1, RV-N4)", () => {
  test("a limit over 100 is refused in a sentence that says the range; 100 is taken", () => {
    expect(pageArgs({ limit: 150 })).toEqual({
      refusal:
        "limit is a whole number from 1 to 100, and 150 is not one; leave it out for a page of 25. Nothing was read.",
    });
    expect(pageArgs({ limit: 100 })).toEqual({ limit: 100 });
    expect(pageArgs({ limit: "100" })).toEqual({ limit: 100 });
    expect("refusal" in pageArgs({ limit: 0 })).toBe(true);
    // The boundary itself (ST4b review 2, R5).
    expect(pageArgs({ limit: 101 })).toEqual({
      refusal:
        "limit is a whole number from 1 to 100, and 101 is not one; leave it out for a page of 25. Nothing was read.",
    });
  });
});

describe("total and the default page, against the filtered list_intents (ST4b review 2, RV2-L1)", () => {
  test("total counts what the filter keeps, finished_omitted the rest, and a page without limit holds 25", async () => {
    const read = await run(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        for (let i = 0; i < 40; i += 1)
          yield* seed(store, "A", `a${String(i).padStart(2, "0")}`, 0);
        yield* sql`UPDATE attempts SET status = 'succeeded', ended_at = 10`;
        yield* sql`UPDATE intents SET status = 'open', claimed_by_attempt_id = NULL`;
        // Ten finished ones, spread through the list.
        yield* sql`UPDATE intents SET status = 'completed_negative', completed_at = 20
          WHERE id IN ('a00', 'a04', 'a08', 'a12', 'a16', 'a20', 'a24', 'a28', 'a32', 'a36')`;
        return {
          live: yield* plannerIntentList(store, "A", false, {}),
          all: yield* plannerIntentList(store, "A", true, {}),
          goalAgent: yield* goalIntentList(store, "A", {}),
        };
      }),
    );
    // R2: total is the 30 unfinished, not the 40 the goal holds.
    expect([
      read.live?.total,
      read.live?.returned,
      read.live?.remaining,
      read.live?.finished_omitted,
    ]).toEqual([30, 25, 5, 10]);
    expect(
      read.live?.intents.some((intent) => intent.intent_id === "a00"),
    ).toBe(false);
    expect(read.live?.next).toBe(
      `5 more intents are not in this answer, all newer than the ones here (this read lists the oldest first): call list_intents(after: "${String(read.live?.cursor)}") for the next page.`,
    );
    // R3: 25 without a limit, finished ones included or not.
    expect([read.all?.total, read.all?.returned, read.all?.remaining]).toEqual([
      40, 25, 15,
    ]);
    expect(read.all?.next).toContain(
      "call list_intents(include_finished: true, after: ",
    );
    expect([read.goalAgent?.total, read.goalAgent?.returned]).toEqual([40, 25]);
    expect(read.goalAgent?.next).toContain("call list_intents(after: ");
  }, 60_000);
});

describe("a worker's neighbours (ST4b fix 1, RV-L4)", () => {
  test("those on its intent's nodes come first, ahead of open and recent ones elsewhere", async () => {
    const neighbours = await run(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        // Concluded and old, on the worker's node; open and recent, elsewhere.
        yield* seed(store, "A", "near", 1);
        for (const name of ["far-1", "far-2", "far-3"])
          yield* seed(store, "A", name, 1);
        yield* seed(store, "A", "own", 1);
        yield* sql`UPDATE attempts SET status = 'succeeded', ended_at = 10`;
        yield* sql`UPDATE intents SET status = 'open', claimed_by_attempt_id = NULL`;
        yield* sql`UPDATE intents SET status = 'completed_negative', completed_at = 20 WHERE id = 'near'`;
        const nodeOf = (intentId: string) =>
          store.resolveSurfacePath(TARGET, `shop.test:8080/items/${intentId}`);
        const name = (intentId: string, path: string) =>
          Effect.gen(function* () {
            const node = yield* nodeOf(path);
            yield* sql`DELETE FROM intent_nodes WHERE intent_id = ${intentId}`;
            yield* sql`INSERT INTO intent_nodes (intent_id, node_id, position)
              VALUES (${intentId}, ${node.nodeId}, 0)`;
          });
        yield* name("own", "own");
        yield* name("near", "own");
        for (const far of ["far-1", "far-2", "far-3"]) yield* name(far, far);
        const task = yield* workerTask(store, {
          goalId: "A",
          intentId: "own",
          briefing: "WORKER BRIEF",
        });
        return (task.task as { graph: { neighbours: readonly string[] } }).graph
          .neighbours;
      }),
    );
    expect(neighbours.map((line) => line.split(" · ")[0])).toEqual([
      "- near",
      "- far-3",
      "- far-2",
      "- far-1",
    ]);
  }, 60_000);
});

describe("a kept cursor and a dismissal (Follow-ups D, RV-N4)", () => {
  test("a kept cursor whose observation is dismissed since is refused, and the reads say so where they describe the cursor and in the refusal (Follow-ups D, RV-N4)", async () => {
    const read = await run(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        yield* seed(store, "A", "a-dismissed", 3);
        const first = yield* listReadableObservations(store, "A", { limit: 1 });
        const questions = yield* openQuestionList(store, "A", { limit: 2 });
        const cursor = first?.cursor ?? "";
        // Dismissed as an operator's Dismiss of a pending positive leaves it: a triage row.
        yield* sql`INSERT INTO observation_triage (id, target_id, intent_id, attempt_id,
            operation_key, operation_id, caller_scope, harness_session_id, worker_id,
            request_hash, claim_key, tested_claim, result_line, input, requests,
            observation_id, status, verdict_reason, decided_by, created_at, updated_at)
          VALUES ('tri_1', ${TARGET}, 'a-dismissed', 'attempt-a-dismissed', 'k1', 'o1',
            's', 'ses', 'w', 'h', 'c', 't', 'r', '{}', '[]', ${cursor}, 'dismissed',
            'not real', 'operator', 1, 1)`;
        return {
          cursor,
          observations: yield* listReadableObservations(store, "A", {
            after: cursor,
          }),
          questionCursor: questions?.cursor ?? "",
          questions: yield* openQuestionList(store, "A", {
            after: questions?.cursor ?? "",
          }),
        };
      }),
    );
    // Both cursors named something of the dismissed observation: both are refused now.
    expect(read.questionCursor.startsWith(read.cursor)).toBe(true);
    expect(read.observations).toBeUndefined();
    expect(read.questions).toBeUndefined();
    expect(unknownCursorRefusal("observation", read.cursor, "A")).toContain(
      "If a page answered it, what it named has been dismissed since. Leave it out for the first page.",
    );
    expect(listPagingLines("observation").join(" ")).toContain(
      "A cursor stops working once the observation it names is dismissed: it is refused, and you read again from the first page.",
    );
    expect(listPagingLines("question").join(" ")).toContain(
      "once the observation that raised its question is dismissed",
    );
    // An intent is never dismissed: nothing is said of it.
    expect(listPagingLines("intent").join(" ")).not.toContain("dismissed");
    expect(unknownCursorRefusal("intent", "x", "A")).not.toContain("dismissed");
  });
});
