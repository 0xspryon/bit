/**
 * What every role reads with `bit_read_task`, and every page of the list reads a fitted
 * briefing's cut lines send a planner to, fits what Claude Code reads whole: under 50,000
 * characters.
 *
 * - **Tasks** (ST3c fix 1, RV-9; ST4b, item 2): the main agent's and a challenger's, with two
 *   earlier stages' drafts (RV2-L1), the butler's, a worker's (RV2-L3) and the goal agent's,
 *   at 20, 50, 150 and 400 intents, for a goal alone and for a goal that reads one of that
 *   size. The round's opening is the real "what changed" block of a first round
 *   (RV2-N1: every ended attempt), and the observations are the size workers write (~1.5 K
 *   in `list_observations`; ST4 review 2 RV2-L3).
 * - **Pages** (ST4b, item 1): `list_observations`, a planner's `list_intents` (with and without
 *   the finished ones) and the goal agent's `list_intents`, paged through from the first page:
 *   every page under the limit, every entry exactly once, and every observation the briefing
 *   indexes — the cut ones included — among them.
 *
 * Questions are taken from real runs (`taskSize.questions.json`: 142 questions planners wrote
 * against the operator's lab, 409 characters on average). Measured the way the agent receives
 * it: `readTaskText` over the task as `taskContent.ts` builds it; a list read's answer as the
 * JSON the tool returns.
 *
 * `BIT_TASK_SIZE_OUT`, when set, names a file the measured sizes are appended to as JSON lines
 * (the ST4b report's table).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ObservationAssetInput } from "@bit/contracts";
import {
  BUTLER_OPENING,
  CHALLENGER_OPENING,
  CHALLENGER_STAGE_BRIEF,
  DRAFTS_SHORT_LINE,
  MAIN_OPENING,
  ROUND_BRIEF,
  readTaskText,
  renderWhatChanged,
  stageMessage,
  stageMessageWithDrafts,
  type StageDrafts,
} from "@bit/prompts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import {
  butlerTask,
  goalAgentTask,
  plannerTask,
  workerTask,
} from "../agent/taskContent";
import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import { sqliteLayer } from "../persistence/sql";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { whatChangedOf } from "../plan/planSupervisor";
import { goalIntentList } from "../mcp/goalTools";
import {
  listReadableObservations,
  openQuestionList,
  plannerIntentList,
} from "../mcp/plannerTools";
import { openQuestionsOf } from "./briefing";
import {
  buildGoalBriefing,
  renderButlerInbox,
  TASK_BRIEFING_MAX_CHARS,
} from "./goalBriefing";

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
const GOAL = "goal-1";
const OBJECTIVE = "Find where the shop's checkout trusts the client.";
const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET };
const QUESTIONS = JSON.parse(
  readFileSync(join(import.meta.dir, "taskSize.questions.json"), "utf8"),
) as string[];
/** A goal's intents as a long goal leaves them: most concluded, some open. */
const STATUSES = [
  "completed_negative",
  "completed_negative",
  "completed_inconclusive",
  "open",
  "proposed",
  "completed_negative",
  "completed_inconclusive",
  "open",
  "proposed",
  "completed_negative",
] as const;
/** Two earlier stages of five drafts each, of real question lengths: twice one real round. */
const DRAFT_STAGES: readonly StageDrafts[] = [1, 2].map((stage) => ({
  stage,
  definitionId: `challenger-${String(stage)}`,
  drafts: Array.from({ length: 5 }, (_, at) => {
    const n = stage * 10 + at;
    return {
      draftId: `d_${String(stage)}${String(at)}`,
      thesis: QUESTIONS[n] ?? "",
      conditions: QUESTIONS[n + 20] ?? "",
      requests: QUESTIONS[n + 40] ?? "",
      whyNew: QUESTIONS[n + 60] ?? "",
      suggestions:
        stage === 1
          ? [{ stage: 2, text: QUESTIONS[n + 80] ?? "" }]
          : ([] as { stage: number; text: string }[]),
    };
  }),
}));
/** A worker's briefing as long as a live one (ST3c review 2: ~2.1 K). */
const WORKER_BRIEFING = `WORKER BRIEF\n\n${QUESTIONS.slice(0, 5).join("\n\n")}`;

const tested = (path: string): ObservationAssetInput => ({
  url: `http://shop.test:8080${path}`,
  method: "POST",
  relation: "tested",
});

/** One observation of the size a worker writes (ST4 review 2's `seed2.ts`). */
const workerSized = (prefix: string, i: number, j: number) => {
  const id = `${prefix}${String(i)}-${String(j)}`;
  return multiCaseInput({
    operationId: `${prefix}op-${String(i)}-${String(j)}`,
    testedClaim: `The server recomputes the price of item ${id} rather than trusting the cart body field, by id or through its lines.`,
    outcome: j % 2 === 0 ? "negative" : "inconclusive",
    resultLine: `The other account was refused item ${id} with 403 and the body {"error": "not yours"}; its owner read it with 200 and the full cart, lines included.`,
    interpretation: `The lab answered item ${id} with "not yours" for the other account and with the cart for its owner, so the read is keyed on the token's account rather than on the id in the path; the check held for both the direct read and the lines sub-resource, which share the handler.`,
    limitations: [
      "Tested only one item id per account",
      "No attempt through other HTTP methods (PUT, PATCH, DELETE)",
      "No fuzzing or parameter manipulation of the id",
    ],
    untestedDimensions: [
      `Whether coupon ${id} stacks with a sale price`,
      "Whether the GraphQL or gRPC surface enforces the same owner check",
      "Whether an expired token of the owner still reads it",
      "Whether item ids of a deleted account become readable",
    ],
    assets: [tested(`/cart/items/${String(i * 100 + j)}`)],
  });
};

/** The large goal a linked reader reads (surface tree ST4 fix 1, RV-M1). */
const SOURCE = "goal-source";

/** Every page of a list read, from the first: their JSON sizes and their entries. */
const allPages = <P, E, Failure>(
  first: () => Effect.Effect<P, Failure>,
  next: (page: P) => (() => Effect.Effect<P, Failure>) | undefined,
  entries: (page: P) => readonly E[],
) =>
  Effect.gen(function* () {
    const sizes: number[] = [];
    const all: E[] = [];
    let read: (() => Effect.Effect<P, Failure>) | undefined = first;
    while (read !== undefined) {
      const page: P = yield* read();
      sizes.push(JSON.stringify(page).length);
      all.push(...entries(page));
      read = next(page);
      if (sizes.length > 1_000) throw new Error("paging never ended");
    }
    return { sizes, all };
  });

/**
 * Every role's task, and every page of the list reads, at `intents` intents of
 * `observationsEach` worker-size observations. Linked: those are the source goal's, and the
 * reader has 5 intents of 2 of its own and reads the source.
 */
const sizesAt = (intents: number, observationsEach: number, linked = false) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const sql = yield* SqlClient.SqlClient;
        // Seeding is thousands of commits, and nothing here outlives the test: not one of
        // them waits for the disk (3.6 ms each on the operator's, half this file's time).
        yield* sql`PRAGMA synchronous = OFF`;
        yield* openStartedGoal(store, HOST, {
          operationId: "open-goal-1",
          goalId: GOAL,
          title: OBJECTIVE,
        });
        if (linked)
          yield* openStartedGoal(store, HOST, {
            operationId: "open-goal-source",
            goalId: SOURCE,
            title: "A large goal the reader reads.",
          });
        const seed = (
          goalId: string,
          prefix: string,
          count: number,
          each: number,
        ) =>
          Effect.gen(function* () {
            for (let i = 0; i < count; i += 1) {
              const intentId = `${prefix}intent-${String(i)}`;
              yield* store.seedAttempt({
                targetId: TARGET,
                goalId,
                goal: OBJECTIVE,
                intentId,
                question: QUESTIONS[i % QUESTIONS.length] ?? "",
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
                  workerSized(prefix, i, j),
                );
            }
            yield* sql`UPDATE attempts SET status = 'succeeded', ended_at = 10`;
            for (let i = 0; i < count; i += 1) {
              const status = STATUSES[i % STATUSES.length] ?? "open";
              yield* sql`UPDATE intents SET status = ${status},
                claimed_by_attempt_id = NULL,
                completed_at = ${status.startsWith("completed_") ? 20 : null}
              WHERE id = ${`${prefix}intent-${String(i)}`}`;
            }
          });
        if (linked) {
          yield* seed(SOURCE, "source-", intents, observationsEach);
          yield* seed(GOAL, "", 5, 2);
          yield* store.linkGoalRead(TARGET, GOAL, SOURCE);
        } else yield* seed(GOAL, "", intents, observationsEach);
        // The real opening of the goal's first round: every ended attempt (RV2-N1).
        const opening = `WHY THIS ROUND STARTED: the operator asked for it (Plan next).\n\n${renderWhatChanged(
          whatChangedOf(
            yield* store.whatChangedSince(GOAL),
            yield* store.roundsForGoal(GOAL),
          ),
        )}`;
        // As the supervisor builds it: at the default ceiling, fitted.
        const built = yield* buildGoalBriefing(GOAL, undefined, {
          opening,
          challengerOpening: `${opening} (challenger)`,
          running: "lines",
          fitChars: TASK_BRIEFING_MAX_CHARS,
        });
        const round = { goalId: GOAL, budget: 3 };
        // The main agent last, after two challengers; a challenger after one.
        const main = stageMessageWithDrafts(
          { opening: MAIN_OPENING, brief: CHALLENGER_STAGE_BRIEF },
          {
            role: "main",
            first: false,
            round: { ...round, briefing: built.rendered },
          },
          DRAFT_STAGES,
        );
        const challenger = stageMessageWithDrafts(
          { opening: CHALLENGER_OPENING, brief: CHALLENGER_STAGE_BRIEF },
          {
            role: "challenger",
            first: false,
            round: { ...round, briefing: built.challengerRendered ?? "" },
            challenger: {
              stage: 3,
              challengerBrief:
                "Look for limits the earlier stages did not test.",
            },
          },
          DRAFT_STAGES,
        );
        const butler = stageMessage(
          { opening: BUTLER_OPENING, brief: ROUND_BRIEF },
          {
            role: "butler",
            first: true,
            round: { ...round, briefing: renderButlerInbox(built.briefing) },
            drafts: "",
          },
        );
        const task = (role: "main" | "challenger", briefing: string) =>
          Effect.map(
            plannerTask(store, {
              role,
              goalId: GOAL,
              roundId: "round-1",
              stage: role === "main" ? 3 : 2,
              briefing,
            }),
            (content) => readTaskText(1, content.task),
          );
        const goalTask = yield* goalAgentTask(store, {
          goalId: GOAL,
          targetName: "shop",
        });
        // A worker on one of the reader's own open intents.
        const workerIntent = "intent-3";
        const worker = yield* workerTask(store, {
          goalId: GOAL,
          intentId: workerIntent,
          briefing: WORKER_BRIEFING,
        });
        const butlerTaskText = readTaskText(
          1,
          (yield* butlerTask(store, {
            goalId: GOAL,
            roundId: "round-1",
            stage: 0,
            briefing: butler.brief ?? "",
          })).task,
        );
        // Every page, from the first, as each tool answers it (ST4b, item 1).
        const observationPages = yield* allPages(
          () => observationPage(store, {}),
          (page) =>
            page.remaining === 0
              ? undefined
              : () => observationPage(store, { after: page.cursor ?? "" }),
          (page) => page.observations.map((each) => each.observation_id),
        );
        const plannerIntentPages = (finished: boolean) =>
          allPages(
            () =>
              Effect.map(
                plannerIntentList(store, GOAL, finished, {}),
                (page) => page ?? expectedPage(),
              ),
            (page) =>
              page.next === null
                ? undefined
                : () =>
                    Effect.map(
                      plannerIntentList(store, GOAL, finished, {
                        after: page.cursor ?? "",
                      }),
                      (next) => next ?? expectedPage(),
                    ),
            (page) => page.intents.map((each) => each.intent_id),
          );
        const goalIntentPages = yield* allPages(
          () =>
            Effect.map(
              goalIntentList(store, GOAL, {}),
              (page) => page ?? expectedPage(),
            ),
          (page) =>
            page.next === null
              ? undefined
              : () =>
                  Effect.map(
                    goalIntentList(store, GOAL, {
                      after: page.cursor ?? "",
                    }),
                    (next) => next ?? expectedPage(),
                  ),
          (page) => page.intents.map((each) => each.intent_id),
        );
        const questionPages = yield* allPages(
          () =>
            Effect.map(
              openQuestionList(store, GOAL, {}),
              (page) => page ?? expectedPage(),
            ),
          (page) =>
            page.next === null
              ? undefined
              : () =>
                  Effect.map(
                    openQuestionList(store, GOAL, {
                      after: page.cursor ?? "",
                    }),
                    (next) => next ?? expectedPage(),
                  ),
          (page) => page.questions.map((each) => each.address),
        );
        const questions = openQuestionsOf(
          yield* store.observationsForGoal(GOAL),
          yield* store.dimensionsForGoal(GOAL),
          yield* store.dimensionLinksForGoal(GOAL),
          yield* store.dimensionSchedulesForGoal(GOAL),
        );
        return {
          main: yield* task("main", main.brief ?? ""),
          challenger: yield* task("challenger", challenger.brief ?? ""),
          butler: butlerTaskText,
          worker: readTaskText(1, worker.task),
          workerTask: worker.task as {
            readonly graph: {
              readonly neighbours: readonly string[];
              readonly not_listed?: string;
            };
          },
          goal: readTaskText(1, goalTask.task),
          goalTask: goalTask.task as {
            readonly graph: {
              readonly intents: readonly string[];
              readonly not_listed?: string;
            };
          },
          rendered: built.rendered,
          listed: built.briefing.listed,
          index: built.briefing.index.map((entry) => entry.observationId),
          observations: built.briefing.index.length,
          questions: built.briefing.openQuestions.length,
          allIntents: (yield* store.intentsForGoal(GOAL)).map(
            (intent) => intent.intentId,
          ),
          observationPages,
          plannerLive: yield* plannerIntentPages(false),
          plannerAll: yield* plannerIntentPages(true),
          goalIntentPages,
          questionPages,
          // In the order list_open_questions pages them: oldest first (ST4b fix 1, RV-M1).
          allQuestions: [...questions]
            .sort(
              (left, right) => left.raisedBy.sequence - right.raisedBy.sequence,
            )
            .map((each) => each.address),
          // Unpaged, for the report: what one answer would have been.
          openQuestionsChars: JSON.stringify(questions).length,
        };
      }).pipe(
        Effect.provide(
          ObservationStore.layerWithClient.pipe(
            Layer.provideMerge(
              sqliteLayer(
                join(
                  (() => {
                    const directory = mkdtempSync(
                      join(tmpdir(), "bit-task-size-"),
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

/** A page a test expected to exist: `after` named an intent it had just been given. */
const expectedPage = (): never => {
  throw new Error("after named no intent of the goal");
};

/** One page of `list_observations` for {@link GOAL}; a cursor it refuses fails the test. */
const observationPage = (
  store: ObservationStore["Service"],
  page: { readonly after?: string; readonly limit?: number },
) =>
  Effect.map(
    listReadableObservations(store, GOAL, page),
    (answer) => answer ?? expectedPage(),
  );

type Sizes = Awaited<ReturnType<typeof sizesAt>>;

/** Appends one size row to `BIT_TASK_SIZE_OUT`, when set (the report's table). */
const record = (label: string, sizes: Sizes) => {
  const out = process.env["BIT_TASK_SIZE_OUT"];
  if (out === undefined || out === "") return;
  appendFileSync(
    out,
    `${JSON.stringify({
      label,
      main: sizes.main.length,
      challenger: sizes.challenger.length,
      butler: sizes.butler.length,
      worker: sizes.worker.length,
      goal: sizes.goal.length,
      briefing: sizes.rendered.length,
      listedObservations: sizes.listed?.observationIds.length,
      observations: sizes.observations,
      listedIntents: sizes.listed?.intentIds?.length,
      workerNeighbours: sizes.workerTask.graph.neighbours.length,
      goalIntents: sizes.goalTask.graph.intents.length,
      listObservationsPages: sizes.observationPages.sizes,
      listIntentsLivePages: sizes.plannerLive.sizes,
      listIntentsAllPages: sizes.plannerAll.sizes,
      goalListIntentsPages: sizes.goalIntentPages.sizes,
      openQuestionsUnpaged: sizes.openQuestionsChars,
      listOpenQuestionsPages: sizes.questionPages.sizes,
    })}\n`,
  );
};

/** What every size, alone or linked, holds. */
const holdsEverywhere = (sizes: Sizes) => {
  for (const [role, text] of [
    ["main", sizes.main],
    ["challenger", sizes.challenger],
    ["butler", sizes.butler],
    ["worker", sizes.worker],
    ["goal", sizes.goal],
  ] as const)
    expect({ role, chars: text.length }).toEqual({
      role,
      chars: Math.min(text.length, CLAUDE_CODE_INLINE_MAX - 1),
    });
  // The intents are listed once: the planner task holds no list beside the briefing.
  expect(sizes.main).not.toContain('"graph"');
  // The fit never empties the observations and the questions for the intents: 30 and 15
  // at the least (OBSERVATION_FLOOR, QUESTION_FLOOR), written out so a changed floor shows.
  const listed = sizes.listed;
  if (listed !== undefined) {
    expect(listed.observationIds.length).toBeGreaterThanOrEqual(
      Math.min(30, sizes.observations),
    );
    expect(listed.questionAddresses.length).toBeGreaterThanOrEqual(
      Math.min(15, sizes.questions),
    );
  }
  // Every page of every list read arrives whole, and paging returns each entry once.
  for (const pages of [
    sizes.observationPages,
    sizes.plannerLive,
    sizes.plannerAll,
    sizes.goalIntentPages,
    sizes.questionPages,
  ]) {
    for (const chars of pages.sizes)
      expect(chars).toBeLessThan(CLAUDE_CODE_INLINE_MAX);
    expect(new Set(pages.all).size).toBe(pages.all.length);
  }
  expect([...sizes.plannerAll.all].sort()).toEqual(
    [...sizes.allIntents].sort(),
  );
  expect([...sizes.goalIntentPages.all].sort()).toEqual(
    [...sizes.allIntents].sort(),
  );
  expect(sizes.questionPages.all).toEqual(sizes.allQuestions);
  // Every observation the briefing indexes — the cut ones too — is on a page.
  const read = new Set(sizes.observationPages.all);
  expect(sizes.index.filter((id) => !read.has(id))).toEqual([]);
  expect(read.size).toBe(sizes.index.length);
  // A cut observation list names the read and the arguments that page through it.
  if (listed !== undefined && listed.observationIds.length < sizes.observations)
    expect(sizes.rendered).toContain(
      `… ${String(sizes.observations - listed.observationIds.length)} more observations are not listed here, so that this task reaches you in one piece: list_observations() lists every one, oldest first, a page at a time: call it again with after set to the cursor each page answers until remaining is 0.`,
    );
  // The drafts of two challengers do not fit whole beside a fitted briefing: one line each.
  if (sizes.main.includes("DRAFTS FROM EARLIER STAGES"))
    expect(sizes.main).toContain(DRAFTS_SHORT_LINE);
  // The goal agent's and a worker's lists, when cut, count the rest.
  const goalIntents = sizes.goalTask.graph.intents.length;
  if (goalIntents < sizes.allIntents.length)
    expect(sizes.goalTask.graph.not_listed).toContain(
      `… ${String(sizes.allIntents.length - goalIntents)} more intents are not listed here`,
    );
  const neighbours = sizes.workerTask.graph.neighbours.length;
  if (neighbours < sizes.allIntents.length - 1)
    expect(sizes.workerTask.graph.not_listed).toContain(
      `… ${String(sizes.allIntents.length - 1 - neighbours)} more of this goal's intents are not listed here`,
    );
  else expect(sizes.workerTask.graph.not_listed).toBeUndefined();
  // At most 20 attempts in "what changed", the rest counted (RV2-N1).
  expect(
    sizes.rendered.split("\n").filter((line) => line.startsWith("- attempt-"))
      .length,
  ).toBeLessThanOrEqual(20);
};

describe("every role's task fits what Claude Code reads whole, and so does every page of the list reads (ST3c fix 1, RV-9; ST4b, items 1 and 2)", () => {
  for (const [intents, observationsEach] of [
    [20, 2],
    [50, 2],
    [150, 2],
    [400, 1],
  ] as const) {
    test(`at ${String(intents)} intents`, async () => {
      const sizes = await sizesAt(intents, observationsEach);
      record(`alone ${String(intents)}`, sizes);
      holdsEverywhere(sizes);
      // Every intent is accounted for: listed, or counted with the read that lists them.
      const shown = sizes.listed?.intentIds;
      if (shown !== undefined && shown.length < intents) {
        expect(sizes.rendered).toContain(
          `## Intents (${String(intents)}; ${String(shown.length)} listed here)`,
        );
        expect(sizes.rendered).toContain(
          `… ${String(intents - shown.length)} more intents are not listed here, so that this task reaches you in one piece: list_intents lists them with their state, oldest first, a page at a time — call it again with after set to the cursor each page answers until remaining is 0.`,
        );
        // Open and recent ones first: the newest one not concluded leads the list.
        const live = Array.from({ length: intents }, (_, at) => at).filter(
          (at) => ["open", "proposed"].includes(STATUSES[at % 10] ?? ""),
        );
        expect(shown[0]).toBe(`intent-${String(live.at(-1))}`);
        // Counted in the section itself: "what changed" names intents too.
        const section =
          sizes.rendered.split("## Intents (")[1]?.split("\n## ")[0] ?? "";
        expect(
          section.split("\n").filter((line) => line.startsWith("- intent-"))
            .length,
        ).toBe(shown.length);
      }
      // The worker's neighbours: every other intent, or as many as fit, counted.
      expect(sizes.workerTask.graph.neighbours.length).toBeGreaterThan(0);
      // The unfinished intents only, by default: the finished ones counted, not listed.
      expect(sizes.plannerLive.all.length).toBe(
        Array.from({ length: intents }, (_, at) => at).filter((at) =>
          ["open", "proposed"].includes(STATUSES[at % 10] ?? ""),
        ).length,
      );
    }, 300_000);
  }
});

describe("a reader linked to a large goal: its tasks and pages still fit, and list_observations pages through what its briefing left out (surface tree ST4 fix 1, RV-M1; ST4b)", () => {
  for (const [intents, observationsEach] of [
    [20, 2],
    [50, 2],
    [150, 2],
    [400, 1],
  ] as const) {
    test(`source at ${String(intents)} intents`, async () => {
      const sizes = await sizesAt(intents, observationsEach, true);
      record(`linked ${String(intents)}`, sizes);
      holdsEverywhere(sizes);
      expect(sizes.observations).toBe(intents * observationsEach + 10);
      if (intents >= 150)
        expect(sizes.listed?.observationIds.length ?? 0).toBeLessThan(
          sizes.observations,
        );
    }, 300_000);
  }
});

/**
 * The list reads at the sizes the reviews measured them overflowing (ST4b, item 1): 90
 * worker-size observations (128 K unpaged, ST4 review 2), 300 (ST4 fix 1: 165 K), and 200
 * intents (ST3c review 2: `list_intents(include_finished)` ~79 K).
 */
describe("list_observations and list_intents answer in pages that each arrive whole (ST4b, item 1)", () => {
  const paged = (intents: number, each: number) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* ObservationStore;
          const sql = yield* SqlClient.SqlClient;
          yield* openStartedGoal(store, HOST, {
            operationId: "open-goal-1",
            goalId: GOAL,
            title: OBJECTIVE,
          });
          for (let i = 0; i < intents; i += 1) {
            const intentId = `intent-${String(i)}`;
            yield* store.seedAttempt({
              targetId: TARGET,
              goalId: GOAL,
              goal: OBJECTIVE,
              intentId,
              question: QUESTIONS[i % QUESTIONS.length] ?? "",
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
              yield* store.recordObservation(caller, workerSized("", i, j));
          }
          yield* sql`UPDATE attempts SET status = 'succeeded', ended_at = 10`;
          yield* sql`UPDATE intents SET status = 'completed_negative', claimed_by_attempt_id = NULL`;
          const first = yield* observationPage(store, {});
          const second = yield* observationPage(store, {
            after: first.cursor ?? "",
            limit: 3,
          });
          // The most a page holds: the size stops it before the count does.
          const widest = yield* observationPage(store, { limit: 100 });
          const all = yield* allPages(
            () => observationPage(store, {}),
            (page) =>
              page.remaining === 0
                ? undefined
                : () => observationPage(store, { after: page.cursor ?? "" }),
            (page) => page.observations,
          );
          const intentPages = yield* allPages(
            () =>
              Effect.map(
                plannerIntentList(store, GOAL, true, {}),
                (page) => page ?? expectedPage(),
              ),
            (page) =>
              page.next === null
                ? undefined
                : () =>
                    Effect.map(
                      plannerIntentList(store, GOAL, true, {
                        after: page.cursor ?? "",
                      }),
                      (next) => next ?? expectedPage(),
                    ),
            (page) => page.intents,
          );
          const firstIntents = yield* plannerIntentList(store, GOAL, true, {});
          return {
            // What one unpaged answer would have been: the whole list in one.
            unpagedChars: JSON.stringify(all.all).length,
            unpagedIntentChars: JSON.stringify(intentPages.all).length,
            first,
            second,
            widest: {
              chars: JSON.stringify(widest).length,
              returned: widest.returned,
              remaining: widest.remaining,
            },
            all: {
              sizes: all.sizes,
              all: all.all.map((each) => each.observation_id),
            },
            intentPages: {
              sizes: intentPages.sizes,
              all: intentPages.all.map((each) => each.intent_id),
            },
            firstIntents,
            unknownAfter: yield* plannerIntentList(store, GOAL, true, {
              after: "no-such-intent",
            }),
          };
        }).pipe(
          Effect.provide(
            ObservationStore.layerWithClient.pipe(
              Layer.provideMerge(
                sqliteLayer(
                  join(
                    (() => {
                      const directory = mkdtempSync(
                        join(tmpdir(), "bit-task-size-"),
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

  for (const [label, intents, each] of [
    ["90 observations", 45, 2],
    ["300 observations", 150, 2],
    ["200 intents", 200, 1],
  ] as const) {
    test(`at ${label}`, async () => {
      const read = await paged(intents, each);
      const out = process.env["BIT_TASK_SIZE_OUT"];
      if (out !== undefined && out !== "")
        appendFileSync(
          out,
          `${JSON.stringify({
            label: `paged ${label}`,
            unpagedObservations: read.unpagedChars,
            unpagedIntentQuestions: read.unpagedIntentChars,
            listObservationsPages: read.all.sizes,
            listIntentsAllPages: read.intentPages.sizes,
          })}\n`,
        );
      const total = intents * each;
      // The sizes the reviews measured: one answer would not have arrived whole.
      if (total >= 90)
        expect(read.unpagedChars).toBeGreaterThan(CLAUDE_CODE_INLINE_MAX);
      if (intents >= 200)
        expect(read.unpagedIntentChars).toBeGreaterThan(CLAUDE_CODE_INLINE_MAX);
      // Each page arrives whole and says what remains and how to get it.
      for (const chars of [...read.all.sizes, ...read.intentPages.sizes])
        expect(chars).toBeLessThan(CLAUDE_CODE_INLINE_MAX);
      expect(read.first.total).toBe(total);
      expect(read.first.returned).toBe(read.first.observations.length);
      expect(read.first.remaining).toBe(total - read.first.returned);
      expect(read.first.next).toBe(
        `${String(read.first.remaining)} more observations are not in this answer, all newer than the ones here (this read lists the oldest first): call list_observations(after: "${String(read.first.cursor)}") for the next page.`,
      );
      // The cursor is the last listed observation's id (ST4b fix 1, RV-L2).
      expect(read.first.cursor).toBe(
        read.first.observations.at(-1)?.observation_id ?? "",
      );
      // A limit is kept, and the next page starts after the cursor.
      expect(read.second.returned).toBe(3);
      const lastFirst = read.first.observations.at(-1)?.sequence ?? 0;
      expect(
        read.second.observations.every((each) => each.sequence > lastFirst),
      ).toBe(true);
      expect(read.second.next).toContain(", limit: 3)");
      // limit: 100 over worker-size observations: the page stops at its size, still whole,
      // and counts the rest — a count alone would have sent 100 of them (~150 K).
      expect(read.widest.chars).toBeLessThan(CLAUDE_CODE_INLINE_MAX);
      if (total >= 90) {
        expect(read.widest.returned).toBeLessThan(Math.min(total, 100));
        expect(read.widest.remaining).toBe(total - read.widest.returned);
      }
      // Paged through, every observation once, oldest first; the last page says none remain.
      expect(read.all.all.length).toBe(total);
      expect(new Set(read.all.all).size).toBe(total);
      expect(read.intentPages.all.length).toBe(intents);
      expect(read.firstIntents?.total).toBe(intents);
      expect(read.firstIntents?.next).toBe(
        `${String(read.firstIntents?.remaining)} more intents are not in this answer, all newer than the ones here (this read lists the oldest first): call list_intents(include_finished: true, after: "${String(read.firstIntents?.cursor)}") for the next page.`,
      );
      expect(read.unknownAfter).toBeUndefined();
    }, 300_000);
  }
});
