/**
 * What a planner stage and a goal agent read with `bit_read_task` fits what Claude Code reads
 * whole (ST3c fix 1, RV-9): under 50,000 characters at 20, 50, 150 and 400 intents, with
 * question lengths taken from real runs (`taskSize.questions.json`: 142 questions planners
 * wrote against the operator's lab, 409 characters on average). Measured the way the agent
 * receives it: `readTaskText` over the task as `taskContent.ts` builds it, the briefing inside
 * the stage brief the supervisor sends (`stageMessage`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ObservationAssetInput } from "@bit/contracts";
import {
  CHALLENGER_OPENING,
  CHALLENGER_STAGE_BRIEF,
  MAIN_OPENING,
  ROUND_BRIEF,
  readTaskText,
  stageMessage,
} from "@bit/prompts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { goalAgentTask, plannerTask } from "../agent/taskContent";
import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import { sqliteLayer } from "../persistence/sql";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { buildGoalBriefing, TASK_BRIEFING_MAX_CHARS } from "./goalBriefing";
import { listReadableObservations } from "../mcp/plannerTools";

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
const OPENING =
  "WHY THIS ROUND STARTED: the operator asked for it (Plan next).\n\nWHAT CHANGED SINCE ROUND 1 BEGAN";
/** Two earlier stages' drafts, about as long as a challenger is handed. */
const DRAFTS = Array.from(
  { length: 4 },
  (_, at) =>
    `Stage ${String(at + 1)} · draft d${String(at + 1)}\nThesis: ${QUESTIONS[at] ?? ""}\nConditions: ${QUESTIONS[at + 10] ?? ""}\nWhy new: ${QUESTIONS[at + 20] ?? ""}`,
).join("\n\n");

const tested = (path: string): ObservationAssetInput => ({
  url: `http://shop.test:8080${path}`,
  method: "POST",
  relation: "tested",
});

/** The large goal a linked reader reads (surface tree ST4 fix 1, RV-M1). */
const SOURCE = "goal-source";

/**
 * The tasks at `intents` intents of `observationsEach` observations. Linked: those are the
 * source goal's, and the reader has 5 intents of 2 of its own and reads the source.
 */
const sizesAt = (intents: number, observationsEach: number, linked = false) =>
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
                  multiCaseInput({
                    operationId: `${prefix}op-${String(i)}-${String(j)}`,
                    testedClaim: `The server recomputes the price of item ${String(j)} of intent ${String(i)} rather than trusting the cart body field.`,
                    outcome: j % 2 === 0 ? "negative" : "inconclusive",
                    resultLine: `result of op-${String(i)}-${String(j)}`,
                    untestedDimensions:
                      j === 0
                        ? [
                            `Whether coupon ${String(i)} stacks with a sale price`,
                          ]
                        : [],
                    assets: [tested(`/cart/items/${String(i * 100 + j)}`)],
                  }),
                );
            }
            yield* sql`UPDATE attempts SET status = 'succeeded', ended_at = 10`;
            for (let i = 0; i < count; i += 1)
              yield* sql`UPDATE intents SET status = ${STATUSES[i % STATUSES.length] ?? "open"},
                claimed_by_attempt_id = NULL
              WHERE id = ${`${prefix}intent-${String(i)}`}`;
          });
        if (linked) {
          yield* seed(SOURCE, "source-", intents, observationsEach);
          yield* seed(GOAL, "", 5, 2);
          yield* store.linkGoalRead(TARGET, GOAL, SOURCE);
        } else yield* seed(GOAL, "", intents, observationsEach);
        // As the supervisor builds it: at the default ceiling, fitted.
        const built = yield* buildGoalBriefing(GOAL, undefined, {
          opening: OPENING,
          challengerOpening: `${OPENING} (challenger)`,
          running: "lines",
          fitChars: TASK_BRIEFING_MAX_CHARS,
        });
        const round = { goalId: GOAL, budget: 3 };
        const main = stageMessage(
          { opening: MAIN_OPENING, brief: ROUND_BRIEF },
          {
            role: "main",
            first: true,
            round: { ...round, briefing: built.rendered },
            drafts: "",
          },
        );
        const challenger = stageMessage(
          { opening: CHALLENGER_OPENING, brief: CHALLENGER_STAGE_BRIEF },
          {
            role: "challenger",
            first: false,
            round: { ...round, briefing: built.challengerRendered ?? "" },
            challenger: {
              stage: 2,
              challengerBrief:
                "Look for limits the earlier stages did not test.",
            },
            drafts: DRAFTS,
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
        return {
          main: yield* task("main", main.brief ?? ""),
          challenger: yield* task("challenger", challenger.brief ?? ""),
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
          // What the left-out line sends the planner to (ST4 fix 1, RV-M1).
          listObservations: (yield* listReadableObservations(store, GOAL))
            .observations,
          observations: built.briefing.index.length,
          questions: built.briefing.openQuestions.length,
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

describe("a planner's and a goal agent's task fit what Claude Code reads whole (ST3c fix 1, RV-9)", () => {
  for (const [intents, observationsEach] of [
    [20, 2],
    [50, 2],
    [150, 2],
    [400, 1],
  ] as const) {
    test(`at ${String(intents)} intents`, async () => {
      const sizes = await sizesAt(intents, observationsEach);
      expect(sizes.main.length).toBeLessThan(CLAUDE_CODE_INLINE_MAX);
      expect(sizes.challenger.length).toBeLessThan(CLAUDE_CODE_INLINE_MAX);
      expect(sizes.goal.length).toBeLessThan(CLAUDE_CODE_INLINE_MAX);
      // The intents are listed once: the task holds no list beside the briefing.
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
      // Every intent is accounted for: listed, or counted with the read that lists them.
      const shown = listed?.intentIds;
      if (shown !== undefined && shown.length < intents) {
        expect(sizes.rendered).toContain(
          `## Intents (${String(intents)}; ${String(shown.length)} listed here)`,
        );
        expect(sizes.rendered).toContain(
          `… ${String(intents - shown.length)} more intents are not listed here, so that this task reaches you in one piece: list_intents lists them`,
        );
        // Open and recent ones first: the newest one not concluded leads the list.
        const live = Array.from({ length: intents }, (_, at) => at).filter(
          (at) => ["open", "proposed"].includes(STATUSES[at % 10] ?? ""),
        );
        expect(shown[0]).toBe(`intent-${String(live.at(-1))}`);
        expect(
          sizes.rendered
            .split("\n")
            .filter((line) => line.startsWith("- intent-")).length,
        ).toBe(shown.length);
      }
      const goalIntents = sizes.goalTask.graph.intents.length;
      expect(goalIntents).toBeGreaterThan(0);
      if (goalIntents < intents)
        expect(sizes.goalTask.graph).toMatchObject({
          not_listed: expect.stringContaining(
            `… ${String(intents - goalIntents)} more intents are not listed here`,
          ),
        });
    }, 120_000);
  }
});

describe("a reader linked to a large goal: its tasks still fit, and list_observations lists what its briefing left out (surface tree ST4 fix 1, RV-M1)", () => {
  for (const [intents, observationsEach] of [
    [20, 2],
    [150, 2],
    [400, 1],
  ] as const) {
    test(`source at ${String(intents)} intents`, async () => {
      const sizes = await sizesAt(intents, observationsEach, true);
      expect(sizes.main.length).toBeLessThan(CLAUDE_CODE_INLINE_MAX);
      expect(sizes.challenger.length).toBeLessThan(CLAUDE_CODE_INLINE_MAX);
      expect(sizes.goal.length).toBeLessThan(CLAUDE_CODE_INLINE_MAX);
      expect(sizes.observations).toBe(intents * observationsEach + 10);
      const listed = new Set(sizes.listed?.observationIds ?? sizes.index);
      const cut = sizes.index.filter((id) => !listed.has(id));
      if (intents >= 150) {
        expect(cut.length).toBeGreaterThan(0);
        expect(sizes.rendered).toContain(
          `… ${String(cut.length)} more observations are not listed here, so that this task reaches you in one piece: list_observations lists every one`,
        );
      }
      // Every observation the briefing indexes — the cut ones included — is in the read its
      // left-out line names, and the source goal's each name the source.
      const read = new Map(
        sizes.listObservations.map((each) => [each.observation_id, each]),
      );
      expect(sizes.index.filter((id) => !read.has(id))).toEqual([]);
      expect(read.size).toBe(sizes.index.length);
      const fromSource = [...read.values()].filter(
        (each) => each.goal_id === SOURCE,
      );
      expect(fromSource.length).toBe(intents * observationsEach);
    }, 120_000);
  }
});
