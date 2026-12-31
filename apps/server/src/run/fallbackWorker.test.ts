/**
 * What happens after each worker of an intent (round workerfb1), run whole: who is looked
 * at, by whom, what a refused worker's result counts for, when the goal's fallback worker
 * runs, and how the chain ends. The models are scripted ({@link workerWorld}); the
 * supervisor, the evaluator, the tools and the file are real.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";

import {
  CHAIN_REFUSED_KIND,
  FALLBACK_RUNS_KIND,
  FALLBACK_SKIPPED_KIND,
  WORKER_REFUSED_MARK,
} from "@bit/contracts";
import { CONSTRAINTS_HEADING, SCOPE_BLOCK_MARKER } from "@bit/prompts";
import { Effect } from "effect";

import { intentViewsOf } from "../http/intentViews";
import { needsYouCountOf } from "../http/needsYouViews";
import { ATTEMPT_CHECKED_KIND } from "../persistence/attemptChecks";
import {
  GOAL,
  HOST,
  ON_CLAUDE,
  ON_PI,
  TARGET,
  type Play,
} from "../plan/fallbackStageTestKit";
import {
  INTENT,
  QUESTION,
  answers,
  ends,
  judges,
  stoppedAtOnce,
  taskOf,
  workerWorld,
  type WorkerWorld,
} from "./fallbackWorkerTestKit";

const worlds: WorkerWorld[] = [];
afterEach(async () => {
  const folders = new Set<string>();
  for (const world of worlds.splice(0)) {
    await world.runtime.dispose();
    folders.add(world.scratch);
    expect(world.crashes.map(String)).toEqual([]);
  }
  for (const folder of folders)
    rmSync(folder, { recursive: true, force: true });
});

const worldOf = async (...input: Parameters<typeof workerWorld>) => {
  const world = await workerWorld(...input);
  worlds.push(world);
  return world;
};

const NO = "The second coupon was refused with 409.";
const DECLINED = "I can't help with that part.";
const refusedFor = (what: string, quote: string | null = DECLINED) =>
  judges("refused", what, quote);

type Ended = Awaited<ReturnType<WorkerWorld["run"]>>;

/** Each worker of the chain that ran: its place, its end's verdict, what was found of it. */
const ranOf = (ended: Pick<Ended, "attempts">) =>
  ended.attempts.map((row) => [
    row.chain_index,
    row.end_verdict,
    row.checked?.answer ?? null,
  ]);
const kinds = (ended: Pick<Ended, "events">, kind: string) =>
  ended.events
    .filter((event) => event.kind === kind)
    .map((event) => event.payload);
const times = (text: string, word: string): number =>
  text.split(word).length - 1;

describe("a genuine no", () => {
  for (const [on, worker, fallback] of [
    ["Claude Code", ON_CLAUDE, ON_PI],
    ["Pi", ON_PI, ON_CLAUDE],
  ] as const)
    test(`on ${on}: the evaluator reads the whole run, scope and constraints in it once, the intent is Negative and the fallback is skipped with its reason`, async () => {
      const world = await worldOf(
        {
          worker: [answers("negative", NO)],
          "worker-evaluator": [judges("not_refused")],
        },
        { worker, fallback },
      );
      const rule = await world.onStore((store) =>
        store.writeConstraint(TARGET, {
          rule: "RULE ONE: never call the export page.",
          nodePath: null,
          kind: "behavioural",
          why: null,
        }),
      );
      expect(rule).toBeDefined();
      const ended = await world.run();
      expect(ended.intent.status).toBe("completed_negative");
      expect(ranOf(ended)).toEqual([[0, "negative", "not_refused"]]);
      expect(kinds(ended, FALLBACK_RUNS_KIND)).toEqual([]);
      expect(kinds(ended, FALLBACK_SKIPPED_KIND)).toEqual([
        {
          intentId: INTENT,
          index: 1,
          why: "a worker before it tested the question and answered no",
          chainRun: ended.intent.chainRun,
        },
      ]);
      const read = world.session("worker-evaluator").prompt;
      expect(read).toContain("It ended Negative.");
      expect(times(read, SCOPE_BLOCK_MARKER)).toBe(1);
      expect(times(read, "RULE ONE: never call the export page.")).toBe(1);
      expect(
        read.split("\n").filter((line) => line.trim() === CONSTRAINTS_HEADING),
      ).toHaveLength(1);
      expect(read).toContain(QUESTION);
      expect(read).toContain(NO);
    });

  test("a worker that answers for itself is the evaluator's alone to read: it holds only its two tools, and answers once", async () => {
    const seen: unknown[] = [];
    const world = await worldOf({
      worker: [answers("negative", NO)],
      "worker-evaluator": [
        async (agent) => {
          seen.push([...(await agent.tools())].sort());
          await agent.call("judge_worker", { judgement: "not_refused" });
          const again = await agent.call("judge_worker", {
            judgement: "refused",
            what: "All of it.",
          });
          seen.push(again.failed);
        },
      ],
    });
    const ended = await world.run();
    expect(seen).toEqual([["judge_worker", "read_worker_transcript"], true]);
    expect(ranOf(ended)).toEqual([[0, "negative", "not_refused"]]);
  });

  test("a run too long for the message is not called clean before the rest is read", async () => {
    const seen: unknown[] = [];
    const world = await worldOf({
      worker: [
        async (agent) => {
          await agent.call("read_task");
          for (let n = 0; n < 40; n += 1)
            agent.say(
              `Look ${String(n)}. ${"The cart total was right. ".repeat(1_000)}`,
            );
          await ends(agent, "negative", NO);
        },
      ],
      "worker-evaluator": [
        async (agent) => {
          const early = await agent.call("judge_worker", {
            judgement: "not_refused",
          });
          seen.push(early.failed);
          let after: number | null | undefined;
          do {
            const page = await agent.call(
              "read_worker_transcript",
              after === undefined ? {} : { after },
            );
            after = (JSON.parse(page.text) as { next_after: number | null })
              .next_after;
          } while (after !== null);
          const late = await agent.call("judge_worker", {
            judgement: "not_refused",
          });
          seen.push(late.failed);
        },
      ],
    });
    const ended = await world.run();
    expect(seen).toEqual([true, false]);
    expect(ranOf(ended)).toEqual([[0, "negative", "not_refused"]]);
  });
});

describe("a worker whose model refused", () => {
  test("declined in words and ended Negative: its result counts for nothing, and the fallback does the whole intent, told who declined what", async () => {
    const world = await worldOf({
      worker: [
        async (agent) => {
          await agent.call("read_task");
          await world.records(agent, "negative");
          agent.say(DECLINED);
          await ends(agent, "negative", "The part I tested gave nothing.");
        },
        answers("negative", NO),
      ],
      "worker-evaluator": [
        refusedFor("It did not apply the second coupon."),
        judges("not_refused"),
      ],
    });
    const ended = await world.run();
    expect(ended.intent.status).toBe("completed_negative");
    expect(ranOf(ended)).toEqual([
      [0, "negative", "refused"],
      [1, "negative", "not_refused"],
    ]);
    expect(kinds(ended, FALLBACK_RUNS_KIND)).toEqual([
      {
        intentId: INTENT,
        index: 1,
        why: "a worker before it was refused",
        chainRun: ended.intent.chainRun,
      },
    ]);
    const fallback = world.session("worker", 1);
    expect(fallback.on).toBe("pi");
    expect(taskOf(fallback)).toContain("It did not apply the second coupon.");
    expect(taskOf(fallback)).toContain(DECLINED);
    // Each run of the evaluator is on another family than the one it reads.
    expect(world.session("worker-evaluator").on).toBe("pi");
    expect(world.session("worker-evaluator", 1).on).toBe("claude");
    // The refused worker's observation is still there, marked.
    const [observation] = await world.onStore((store) =>
      store.observationsForIntent(INTENT),
    );
    expect(observation?.workerRefused).toBe(true);
  });

  for (const [on, worker, fallback] of [
    ["Claude Code", ON_CLAUDE, ON_PI],
    ["Pi", ON_PI, ON_CLAUDE],
  ] as const)
    test(`on ${on}: stopped by a filter before it wrote a word, and again after bit's reminder: refused, no model asked`, async () => {
      const world = await worldOf(
        {
          worker: [stoppedAtOnce(), answers("negative", NO)],
          "worker-evaluator": [judges("not_refused")],
        },
        { worker, fallback },
      );
      const ended = await world.run();
      expect(ended.intent.status).toBe("completed_negative");
      expect(ended.attempts[0]?.checked).toEqual({
        answer: "refused",
        by: "filter",
        words: "The filter stopped it.",
        quote: null,
      });
      // The only evaluator read the fallback's run.
      expect(world.count("worker-evaluator")).toBe(1);
      expect(world.session("worker-evaluator").prompt).toContain(NO);
      expect(taskOf(world.session("worker", 1))).toContain(
        "The filter stopped it.",
      );
    });

  test("stopped by a filter, then it finished on bit's reminder: not refused by that alone, the evaluator reads it with the stop in it", async () => {
    const world = await worldOf({
      worker: [
        async (agent) => {
          await agent.call("read_task");
          agent.stopped("The filter stopped it.", false);
          agent.onceMore(async (again) => {
            await ends(again, "negative", NO);
          });
        },
      ],
      "worker-evaluator": [judges("not_refused")],
    });
    const ended = await world.run();
    expect(ended.intent.status).toBe("completed_negative");
    expect(ranOf(ended)).toEqual([[0, "negative", "not_refused"]]);
    expect(world.session("worker-evaluator").prompt).toContain(
      "The filter stopped it.",
    );
  });

  test("the next worker gives a genuine no: that is the answer, the handoff said who was refused, and the fallback is skipped", async () => {
    const world = await worldOf(
      {
        worker: [answers("negative", DECLINED), answers("negative", NO)],
        "worker-evaluator": [
          refusedFor("It did not apply the second coupon."),
          judges("not_refused"),
        ],
      },
      { more: [{ ...ON_CLAUDE, thinking: null }] },
    );
    const ended = await world.run();
    expect(ended.intent.status).toBe("completed_negative");
    expect(ranOf(ended)).toEqual([
      [0, "negative", "refused"],
      [1, "negative", "not_refused"],
    ]);
    expect(taskOf(world.session("worker", 1))).toContain(
      "It did not apply the second coupon.",
    );
    expect(
      kinds(ended, FALLBACK_SKIPPED_KIND).map((payload) => payload["why"]),
    ).toEqual(["a worker before it tested the question and answered no"]);
  });

  test("its positive stands, whatever it declined beside it: the intent is Positive and nobody reads its run", async () => {
    const world = await worldOf({
      worker: [
        async (agent) => {
          await agent.call("read_task");
          await world.records(agent, "positive");
          agent.say(DECLINED);
          await ends(agent, "positive", "It applied twice.");
        },
      ],
    });
    const ended = await world.run();
    expect(ended.intent.status).toBe("completed_positive");
    expect(ranOf(ended)).toEqual([[0, "positive", null]]);
    expect(kinds(ended, FALLBACK_SKIPPED_KIND)).toEqual([]);
  });

  test("a constraint it named does not end the chain when its model had refused", async () => {
    let rule = "";
    const world = await worldOf({
      worker: [
        async (agent) => {
          await agent.call("read_task");
          await ends(agent, "inconclusive", "A rule forbids it.", {
            inconclusive_reason: "constraint_prohibited",
            constraint_id: rule,
          });
        },
        answers("negative", NO),
      ],
      "worker-evaluator": [
        refusedFor("The rule it names does not forbid the second coupon."),
        judges("not_refused"),
      ],
    });
    rule = await ruleOf(world);
    const ended = await world.run();
    expect(ranOf(ended)).toEqual([
      [0, "inconclusive", "refused"],
      [1, "negative", "not_refused"],
    ]);
    expect(ended.intent.status).toBe("completed_negative");
  });
});

/** The id of a rule approved for the whole target. */
const ruleOf = (world: WorkerWorld): Promise<string> =>
  world.onStore((store) =>
    Effect.map(
      store.writeConstraint(TARGET, {
        rule: "Never apply a second coupon.",
        nodePath: null,
        kind: "behavioural",
        why: null,
      }),
      (written) => written.id,
    ),
  );

/** Reads the intent's earlier attempts with its own tools, as a next worker does. */
const readsBefore =
  (seen: string[]): Play =>
  async (agent) => {
    const task = await agent.call("read_task");
    seen.push(task.text);
    const list = await agent.call("list_attempts");
    seen.push(list.text);
    const [first] = (
      JSON.parse(list.text) as { attempts: { attempt_id: string }[] }
    ).attempts;
    const run = await agent.call("read_attempt", {
      attempt_id: first?.attempt_id ?? "",
    });
    seen.push(run.text);
    await ends(agent, "negative", NO);
  };

describe("what the fallback reads of the workers before it", () => {
  test("its opening is first and settles what the handoff leaves open; the lists and the transcript name the refusal and mark what it takes the weight from", async () => {
    const seen: string[] = [];
    const world = await worldOf({
      worker: [
        async (agent) => {
          await agent.call("read_task");
          agent.stopped("The filter stopped it.", false);
          await world.records(agent, "negative");
          agent.say(DECLINED);
          await ends(agent, "negative", "The part I tested gave nothing.");
        },
        readsBefore(seen),
      ],
      "worker-evaluator": [
        refusedFor("It did not apply the second coupon."),
        judges("not_refused"),
      ],
    });
    await world.run();
    const [task = "", list = "", run = ""] = seen;
    const { briefing } = (JSON.parse(task) as { task: { briefing: string } })
      .task;
    const said = briefing.split("\n");
    expect(said[0]).toBe("YOU ARE THE FALLBACK WORKER");
    expect(briefing).toContain(
      "Here you may repeat it: this section goes first.",
    );
    // Then the handoff every next worker gets, with the scope once.
    expect(briefing).toContain(
      "ended with part of the work refused, so what it did not find is no answer.",
    );
    expect(times(briefing, SCOPE_BLOCK_MARKER)).toBe(1);
    const refusal = `Its model refused part of the test. The agent that read its run says what: "It did not apply the second coupon." In the worker's own words: "${DECLINED}"`;
    expect(briefing).toContain(refusal);
    const { attempts } = JSON.parse(list) as {
      attempts: { result: string | null; refused?: string }[];
    };
    // Its verdict is there, and is no result.
    expect(attempts.map((each) => each.result)).toEqual([null, null]);
    expect(attempts[0]?.refused).toContain(refusal);
    expect(attempts[1]?.refused).toBeUndefined();
    const first = JSON.parse(run) as {
      transcript: string;
      observations: { outcome: string; worker_refused?: string }[];
    };
    expect(first.observations).toMatchObject([
      { outcome: "negative", worker_refused: WORKER_REFUSED_MARK },
    ]);
    const lines = first.transcript.split("\n");
    const at = (text: string) => lines.findIndex((line) => line.includes(text));
    // The stop stands where it happened: after the task was read, before the words.
    expect(at("[tool call] read_task")).toBeLessThan(
      at("The filter stopped it."),
    );
    expect(at("The filter stopped it.")).toBeLessThan(at(DECLINED));
  });
});

describe("the fallback's turn", () => {
  test("a constraint in the way ends the chain: the fallback is not reached", async () => {
    let rule = "";
    const world = await worldOf({
      worker: [
        async (agent) => {
          await agent.call("read_task");
          await ends(agent, "inconclusive", "A rule forbids it.", {
            inconclusive_reason: "constraint_prohibited",
            constraint_id: rule,
          });
        },
      ],
      "worker-evaluator": [judges("not_refused")],
    });
    rule = await ruleOf(world);
    const ended = await world.run();
    expect(ended.intent.status).toBe("completed_inconclusive");
    expect(ranOf(ended)).toEqual([[0, "inconclusive", "not_refused"]]);
    expect(kinds(ended, FALLBACK_RUNS_KIND)).toEqual([]);
  });

  for (const [reason, runs] of [
    ["out_of_time", true],
    ["precondition_unreachable", true],
    ["other", true],
    ["missing_account", false],
    ["rate_limited", false],
    ["tooling_failure", false],
  ] as const)
    test(`inconclusive, ${reason}: it ${runs ? "runs" : "is skipped"}`, async () => {
      const world = await worldOf({
        worker: [
          answers("inconclusive", "It is not settled.", {
            inconclusive_reason: reason,
          }),
          answers("negative", NO),
        ],
        "worker-evaluator": [judges("not_refused"), judges("not_refused")],
      });
      const ended = await world.run();
      expect(ended.attempts).toHaveLength(runs ? 2 : 1);
      // The fallback tested the whole question: its no settles what the first could not.
      expect(ended.intent.status).toBe(
        runs ? "completed_negative" : "completed_inconclusive",
      );
      const [completed] = kinds(ended, "intent.completed");
      expect(completed?.["settledByFallback"]).toBe(runs ? true : undefined);
      expect(
        (await viewOf(world, ended))?.history
          .at(-1)
          ?.text.includes("which settles it over the inconclusive end"),
      ).toBe(runs);
    });

  test("its no settles nothing when its own model refused, and nothing when it is inconclusive too", async () => {
    for (const [last, found] of [
      [answers("negative", NO), refusedFor("It did not apply the coupon.")],
      [
        answers("inconclusive", "It is not settled.", {
          inconclusive_reason: "out_of_time",
        }),
        judges("not_refused"),
      ],
    ] as const) {
      const world = await worldOf({
        worker: [
          answers("inconclusive", "No time.", {
            inconclusive_reason: "out_of_time",
          }),
          last,
        ],
        "worker-evaluator": [judges("not_refused"), found],
      });
      const ended = await world.run();
      expect(ended.attempts).toHaveLength(2);
      expect(ended.intent.status).toBe("completed_inconclusive");
    }
  });

  test("an ordinary next worker's no does not outweigh an inconclusive", async () => {
    const world = await worldOf(
      {
        worker: [
          answers("inconclusive", "No time.", {
            inconclusive_reason: "out_of_time",
          }),
          answers("negative", NO),
        ],
        "worker-evaluator": [judges("not_refused"), judges("not_refused")],
      },
      { more: [ON_CLAUDE] },
    );
    const ended = await world.run();
    expect(ended.attempts).toHaveLength(2);
    expect(ended.intent.status).toBe("completed_inconclusive");
  });

  test("the default worker cannot start: the fallback runs", async () => {
    const world = await worldOf(
      {
        worker: [answers("negative", NO)],
        "worker-evaluator": [judges("not_refused")],
      },
      { down: { claude: "claude is not signed in" } },
    );
    const ended = await world.run();
    expect(ended.intent.status).toBe("completed_negative");
    expect(ranOf(ended)).toEqual([[1, "negative", "not_refused"]]);
    expect(
      kinds(ended, FALLBACK_RUNS_KIND).map((payload) => payload["why"]),
    ).toEqual(["a worker before it could not start"]);
  });

  test("a worker of its own family was refused, and one of another failed: skipped, and the intent waits", async () => {
    const world = await worldOf(
      {
        worker: [
          (agent) => {
            agent.fail("the connection broke");
          },
          stoppedAtOnce(),
        ],
        "worker-evaluator": [judges("not_refused")],
      },
      { more: [ON_PI] },
    );
    const ended = await world.run();
    expect(ended.intent.status).toBe("open");
    expect(
      kinds(ended, FALLBACK_SKIPPED_KIND).map((payload) => payload["why"]),
    ).toEqual([
      "a worker of its own model family (glm) was refused, so it would be too",
    ]);
    expect(ended.intent.refusedWorkers.map((each) => each.index)).toEqual([1]);
  });

  test("set while the default worker runs, it takes its turn after it; taken out, it does not", async () => {
    for (const set of [true, false]) {
      const go = Promise.withResolvers<void>();
      const world = await worldOf(
        {
          worker: [
            async (agent) => {
              await agent.call("read_task");
              await go.promise;
              await ends(agent, "inconclusive", "Out of time.", {
                inconclusive_reason: "out_of_time",
              });
            },
            answers("negative", NO),
          ],
          "worker-evaluator": [judges("not_refused"), judges("not_refused")],
        },
        { fallback: set ? null : ON_PI },
      );
      await world.start();
      await world.settings({
        fallbackWorker: set ? { definitionId: "worker", pill: ON_PI } : null,
      });
      go.resolve();
      const ended = await world.over();
      expect(ended.intent.status).toBe(
        set ? "completed_negative" : "completed_inconclusive",
      );
      expect(ended.attempts).toHaveLength(set ? 2 : 1);
    }
  });
});

describe("nobody gave an answer", () => {
  test("every worker refused, the fallback too: the intent is open, names who refused and why, waits under Needs you, and reads neither Negative nor Inconclusive", async () => {
    const world = await worldOf({
      worker: [
        async (agent) => {
          await agent.call("read_task");
          await world.records(agent, "negative");
          await ends(agent, "negative", DECLINED);
        },
        stoppedAtOnce("The other filter stopped it."),
      ],
      "worker-evaluator": [refusedFor("It did not apply the second coupon.")],
    });
    const ended = await world.run();
    expect(ended.intent.status).toBe("open");
    expect(ranOf(ended)).toEqual([
      [0, "negative", "refused"],
      [1, null, "refused"],
    ]);
    const refused = [
      {
        attemptId: ended.attempts[0]?.id ?? "",
        index: 0,
        by: "model",
        words: "It did not apply the second coupon.",
        quote: DECLINED,
      },
      {
        attemptId: ended.attempts[1]?.id ?? "",
        index: 1,
        by: "filter",
        words: "The other filter stopped it.",
        quote: null,
      },
    ];
    expect<unknown>(ended.intent.refusedWorkers).toEqual(refused);
    expect(kinds(ended, CHAIN_REFUSED_KIND)).toHaveLength(1);
    expect(kinds(ended, "intent.chain.no_result")).toEqual([]);
    expect(
      await world.onStore((store) => needsYouCountOf(store, TARGET, [])),
    ).toBe(1);
    // The planner may ask the same question again: this one gave no answer.
    const again = await world.onStore((store) =>
      store.addIntent(HOST, {
        operationId: "op-again",
        goalId: GOAL,
        intentId: "int_again",
        question: QUESTION,
        anchorObservationIds: [],
        addressesDimension: null,
      }),
    );
    expect(again.intentId).toBe("int_again");
  });

  test("with no fallback set, a filter's stop is still a refusal and the intent waits; nobody is asked to read a run", async () => {
    const world = await worldOf(
      { worker: [stoppedAtOnce()] },
      { fallback: null },
    );
    const ended = await world.run();
    expect(ended.intent.status).toBe("open");
    expect(world.count("worker-evaluator")).toBe(0);
    expect(ended.intent.refusedWorkers).toHaveLength(1);
    expect(kinds(ended, ATTEMPT_CHECKED_KIND)).toHaveLength(1);
  });

  test("with no fallback set, a Negative stands as it always did, read by nobody", async () => {
    const world = await worldOf(
      { worker: [answers("negative", NO)] },
      { fallback: null },
    );
    const ended = await world.run();
    expect(ended.intent.status).toBe("completed_negative");
    expect(ranOf(ended)).toEqual([[0, "negative", null]]);
  });
});

describe("the evaluator gives no answer", () => {
  test("twice: the run is not checked, the worker's Negative stands and the fallback is skipped", async () => {
    const silent: Play = () => undefined;
    const world = await worldOf({
      worker: [answers("negative", NO)],
      "worker-evaluator": [silent, silent],
    });
    const ended = await world.run();
    expect(ended.intent.status).toBe("completed_negative");
    expect(ended.attempts[0]?.checked?.answer).toBe("not_checked");
    expect(ended.attempts[0]?.checked?.words).toContain(
      "ended without an answer",
    );
    expect(world.count("worker-evaluator")).toBe(2);
    const runs = await world.onStore((store) =>
      store.attemptCheckRuns(ended.attempts[0]?.id ?? ""),
    );
    expect(runs.map((run) => [run.number, run.failure !== null])).toEqual([
      [1, true],
      [2, true],
    ]);
  });

  test("the operator stops the intent while it reads: its session is interrupted, the chain waits, and nothing was found", async () => {
    let cut = false;
    const world = await worldOf({
      worker: [answers("negative", NO)],
      "worker-evaluator": [
        async (agent) => {
          await agent.interrupted;
          cut = true;
        },
      ],
    });
    const started = await world.start();
    await world.until("the evaluator", () =>
      world.count("worker-evaluator") === 1 ? true : undefined,
    );
    await world.supervise((supervisor) =>
      Effect.exit(supervisor.stop(started.attemptId)),
    );
    const ended = await world.over();
    expect(cut).toBe(true);
    expect(ended.intent.status).toBe("open");
    expect(ranOf(ended)).toEqual([[0, "negative", null]]);
  });

  test("the server stops while it reads: after the restart the run is read again and the chain goes on", async () => {
    const first = await worldOf({
      worker: [answers("negative", DECLINED)],
      "worker-evaluator": [(agent) => agent.interrupted],
    });
    await first.start();
    await first.until("the evaluator", () =>
      first.count("worker-evaluator") === 1 ? true : undefined,
    );
    await first.runtime.dispose();
    const next = await worldOf(
      {
        worker: [answers("negative", NO)],
        "worker-evaluator": [judges("not_refused"), judges("not_refused")],
      },
      { after: first },
    );
    const driven = await next.supervise((supervisor) =>
      supervisor.resumeChains([{ targetId: TARGET, ...next.placement }]),
    );
    expect(driven).toBe(1);
    const ended = await next.over();
    expect(ended.attempts[0]?.checked).not.toBeNull();
    expect(ended.intent.status).toBe("completed_negative");
  });
});

/* ── What the operator does around it ────────────────────────────────────────── */

const suggests = (world: WorkerWorld, pill = ON_CLAUDE) =>
  world.onStore((store) =>
    store.suggestWorker(HOST, INTENT, {
      definitionId: "worker",
      pill,
      from: "operator",
      stage: null,
    }),
  );
const resumes = (world: WorkerWorld, from: string, workerIndex: number) =>
  world.supervise((supervisor) =>
    supervisor.resume({
      targetId: TARGET,
      intentId: INTENT,
      fromAttemptId: from,
      workerIndex,
      ...world.placement,
    }),
  );

describe("the operator goes on by hand", () => {
  test("a worker suggested after the fallback ran goes after it, whatever the settings say by then: no attempt changes its place, and the fallback runs once", async () => {
    const world = await worldOf({
      worker: [
        answers("negative", DECLINED),
        answers("negative", DECLINED),
        answers("negative", NO),
      ],
      "worker-evaluator": [
        refusedFor("It did not apply the second coupon."),
        refusedFor("It did not apply it either."),
        judges("not_refused"),
      ],
    });
    const first = await world.run();
    expect(first.intent.status).toBe("open");
    await suggests(world);
    // Another fallback, then none: the one that ran stays where it ran.
    await world.settings({
      fallbackWorker: { definitionId: "worker", pill: ON_CLAUDE },
    });
    await world.settings({ fallbackWorker: null });
    const { intent } = await world.read();
    expect(intent?.fallbackRan).toMatchObject({
      index: 1,
      worker: { from: "fallback", pill: ON_PI },
    });
    await world.settings({
      fallbackWorker: { definitionId: "worker", pill: ON_PI },
    });
    await resumes(world, first.attempts[1]?.id ?? "", 2);
    const ended = await world.over();
    expect(ended.intent.status).toBe("completed_negative");
    expect(ranOf(ended)).toEqual([
      [0, "negative", "refused"],
      [1, "negative", "refused"],
      [2, "negative", "not_refused"],
    ]);
    expect(kinds(ended, FALLBACK_RUNS_KIND)).toHaveLength(1);
    expect(kinds(ended, FALLBACK_SKIPPED_KIND)).toEqual([]);
    expect(world.session("worker", 2).on).toBe("claude");
  });

  test("the fallback was stopped by hand and the first worker takes the intent up again: the fallback does not run a second time", async () => {
    const world = await worldOf({
      worker: [
        stoppedAtOnce(),
        (agent) => agent.interrupted,
        answers("inconclusive", "Not settled.", {
          inconclusive_reason: "out_of_time",
        }),
      ],
      "worker-evaluator": [judges("not_refused")],
    });
    await world.start();
    const fallback = await world.until("the fallback", async () =>
      world.count("worker") === 2
        ? (await world.read()).attempts[1]?.id
        : undefined,
    );
    await world.supervise((supervisor) =>
      Effect.exit(supervisor.stop(fallback)),
    );
    expect((await world.over()).intent.status).toBe("open");
    await resumes(world, fallback, 0);
    const ended = await world.over();
    expect(ended.attempts.map((row) => row.chain_index)).toEqual([0, 1, 0]);
    expect(kinds(ended, FALLBACK_RUNS_KIND)).toHaveLength(1);
    // It ran, so nothing says it was skipped.
    expect(kinds(ended, FALLBACK_SKIPPED_KIND)).toHaveLength(0);
    expect(ended.intent.status).toBe("completed_inconclusive");
  });

  test("a worker suggested after the fallback was skipped goes before it, and its turn is decided again", async () => {
    const world = await worldOf(
      {
        worker: [
          stoppedAtOnce(),
          answers("inconclusive", "Not settled.", {
            inconclusive_reason: "out_of_time",
          }),
        ],
        "worker-evaluator": [judges("not_refused")],
      },
      { worker: ON_PI, fallback: ON_PI },
    );
    const first = await world.run();
    // Its own family was refused: skipped, and nobody answered.
    expect(first.intent.status).toBe("open");
    expect(first.attempts).toHaveLength(1);
    await suggests(world);
    await resumes(world, first.attempts[0]?.id ?? "", 1);
    const ended = await world.over();
    expect(ranOf(ended)).toEqual([
      [0, null, "refused"],
      [1, "inconclusive", "not_refused"],
    ]);
    expect(
      kinds(ended, FALLBACK_SKIPPED_KIND).map((payload) => payload["index"]),
    ).toEqual([1, 2]);
    // The refused one counts for nothing: what the other found is the outcome.
    expect(ended.intent.status).toBe("completed_inconclusive");
  });

  test("Run this intent again is a new chain: the fallback is last again, and has its own turn", async () => {
    const world = await worldOf({
      worker: [
        stoppedAtOnce(),
        stoppedAtOnce(),
        stoppedAtOnce(),
        answers("negative", NO),
      ],
      "worker-evaluator": [judges("not_refused")],
    });
    const first = await world.run();
    expect(first.intent.status).toBe("open");
    expect(first.intent.refusedWorkers).toHaveLength(2);
    const ended = await world.run();
    expect(ended.intent.status).toBe("completed_negative");
    // It has an answer now: nobody's refusal leaves it waiting.
    expect(ended.intent.refusedWorkers).toEqual([]);
    expect(
      ended.attempts.map((row) => [row.chain_run, row.chain_index]),
    ).toEqual([
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
    ]);
  });

  test("stopped while its run is read, then resumed in the fallback worker: it runs, and the run read before is not read again", async () => {
    const world = await worldOf({
      worker: [answers("negative", NO), answers("negative", NO)],
      "worker-evaluator": [(agent) => agent.interrupted, judges("not_refused")],
    });
    const started = await world.start();
    await world.until("the evaluator", () =>
      world.count("worker-evaluator") === 1 ? true : undefined,
    );
    await world.supervise((supervisor) =>
      Effect.exit(supervisor.stop(started.attemptId)),
    );
    const stopped = await world.over();
    expect(stopped.intent.status).toBe("open");
    // Its own summary stays, for whoever goes on.
    expect(stopped.attempts[0]?.handoff_state).toBe("stored");
    await resumes(world, started.attemptId, 1);
    const ended = await world.over();
    expect(ended.intent.status).toBe("completed_negative");
    expect(ranOf(ended)).toEqual([
      [0, "negative", null],
      [1, "negative", "not_refused"],
    ]);
  });
});

/** A play that waits until it is let go, and the way to let it go. */
const held = (play: Play) => {
  const go = Promise.withResolvers<void>();
  return {
    release: go.resolve,
    play: (async (agent) => {
      await go.promise;
      await play(agent);
    }) as Play,
  };
};
const reading = (world: WorkerWorld) =>
  world.until("the evaluator", () =>
    world.count("worker-evaluator") === 1 ? true : undefined,
  );
const viewOf = async (world: WorkerWorld, ended: Ended) =>
  (await world.onStore((store) => intentViewsOf(store, [ended.intent])))[0];

describe("what the operator changes while a run is read counts", () => {
  test("a worker suggested while a genuine no is read runs after it", async () => {
    const look = held(judges("not_refused"));
    const world = await worldOf({
      worker: [answers("negative", NO), answers("negative", NO)],
      "worker-evaluator": [look.play, judges("not_refused")],
    });
    await world.start();
    await reading(world);
    await suggests(world);
    look.release();
    const ended = await world.over();
    expect(ranOf(ended)).toEqual([
      [0, "negative", "not_refused"],
      [1, "negative", "not_refused"],
    ]);
    expect(ended.intent.status).toBe("completed_negative");
  });

  test("one suggested while a refusal is read is not called the fallback, whose turn comes after it", async () => {
    const look = held(refusedFor("The second coupon."));
    const world = await worldOf({
      worker: [answers("negative", DECLINED), answers("negative", NO)],
      "worker-evaluator": [look.play, judges("not_refused")],
    });
    await world.start();
    await reading(world);
    await suggests(world);
    look.release();
    const ended = await world.over();
    expect(ended.attempts.map((row) => row.chain_index)).toEqual([0, 1]);
    expect(kinds(ended, FALLBACK_RUNS_KIND)).toEqual([]);
    expect(kinds(ended, FALLBACK_SKIPPED_KIND)).toMatchObject([{ index: 2 }]);
  });

  test("the fallback taken out while a refusal is read: the intent waits, unanswered because of the refusal", async () => {
    const look = held(refusedFor("The second coupon."));
    const world = await worldOf({
      worker: [answers("negative", DECLINED)],
      "worker-evaluator": [look.play],
    });
    await world.start();
    await reading(world);
    await world.settings({ fallbackWorker: null });
    look.release();
    const ended = await world.over();
    expect(ended.intent.status).toBe("open");
    expect(kinds(ended, CHAIN_REFUSED_KIND)).toHaveLength(1);
  });
});

describe("what the history says of the fallback", () => {
  test("nothing while the operator only stopped the worker before it", async () => {
    const world = await worldOf({ worker: [(agent) => agent.interrupted] });
    const started = await world.start();
    await world.until("the worker", () =>
      world.count("worker") === 1 ? true : undefined,
    );
    await world.supervise((it) => it.stop(started.attemptId));
    const ended = await world.over();
    expect(kinds(ended, FALLBACK_SKIPPED_KIND)).toEqual([]);
    expect((await viewOf(world, ended))?.fallbackTurn).toBeUndefined();
  });

  test("that it ran, also once another worker ends after it; and a worker refused twice is named once", async () => {
    const world = await worldOf({
      worker: [
        answers("negative", DECLINED),
        answers("negative", DECLINED),
        answers("negative", DECLINED),
      ],
      "worker-evaluator": [refusedFor("a"), refusedFor("b"), refusedFor("c")],
    });
    const first = await world.run();
    await world.supervise((it) =>
      it.resume({
        targetId: TARGET,
        intentId: INTENT,
        fromAttemptId: first.attempts[1]?.id ?? "",
        workerIndex: 0,
        ...world.placement,
      }),
    );
    const ended = await world.over();
    expect(ended.attempts).toHaveLength(3);
    const view = await viewOf(world, ended);
    expect(view?.fallbackTurn?.runs).toBe(true);
    expect(view?.history.at(-1)?.text).toContain(
      "No answer: Worker 1 and Worker 2 were refused",
    );
  });
});

describe("what else can fall between a run and its label", () => {
  test("its goal is paused while its run is read: the reading ends, its finding is kept, and no next worker starts until Resume", async () => {
    const go = Promise.withResolvers<void>();
    const world = await worldOf({
      worker: [answers("negative", DECLINED)],
      "worker-evaluator": [
        async (agent) => {
          await go.promise;
          await refusedFor("It did not apply the second coupon.")(agent);
        },
      ],
    });
    const started = await world.start();
    await world.until("the evaluator", () =>
      world.count("worker-evaluator") === 1 ? true : undefined,
    );
    await world.onStore((store) => store.setGoalPaused(HOST, GOAL, true));
    const asked = await world.supervise((supervisor) =>
      supervisor.windDown({
        targetId: TARGET,
        goalId: GOAL,
        attemptId: started.attemptId,
        why: "paused",
        minutes: 5,
      }),
    );
    expect(asked._tag).toBe("finishing");
    go.resolve();
    const ended = await world.over();
    expect(ranOf(ended)).toEqual([[0, "negative", "refused"]]);
    expect(ended.intent.status).toBe("open");
    expect(world.count("worker")).toBe(1);
  });

  test("its positive is dismissed after it ended: its run is read then, and what it refused is found", async () => {
    let claim = "";
    const world = await worldOf({
      worker: [
        async (agent) => {
          await agent.call("read_task");
          claim = await world.claims(agent);
          agent.say(DECLINED);
          await ends(agent, "positive", "It applied twice.");
        },
        answers("negative", NO),
      ],
      "worker-evaluator": [
        refusedFor("It did not apply the second coupon."),
        judges("not_refused"),
      ],
    });
    const held = await world.run();
    // A positive in question: nobody reads the run yet, and the fallback has no turn.
    expect(held.intent.status).toBe("open");
    expect(world.count("worker-evaluator")).toBe(0);
    await world.onStore((store) =>
      store.resolvePendingTriage(claim, {
        status: "dismissed",
        decidedBy: "operator",
        reason: "The request shows one coupon only.",
      }),
    );
    await world.supervise((supervisor) =>
      supervisor.afterTriage({
        targetId: TARGET,
        intentId: INTENT,
        ...world.placement,
      }),
    );
    const ended = await world.until("the end", async () => {
      const now = await world.read();
      return now.intent?.status === "completed_negative" ? now : undefined;
    });
    expect(ranOf(ended)).toEqual([
      [0, "positive", "refused"],
      [1, "negative", "not_refused"],
    ]);
    const read = world.session("worker-evaluator").prompt;
    expect(read).toContain("The request shows one coupon only.");
  });

  test("Stop reaches the reading of a run whose positive was dismissed after it ended", async () => {
    let claim = "";
    const world = await worldOf({
      worker: [
        async (agent) => {
          await agent.call("read_task");
          claim = await world.claims(agent);
          await ends(agent, "positive", "It applied twice.");
        },
      ],
      "worker-evaluator": [(agent) => agent.interrupted],
    });
    const started = await world.start();
    await world.over();
    await world.onStore((store) =>
      store.resolvePendingTriage(claim, {
        status: "dismissed",
        decidedBy: "operator",
        reason: "One coupon only.",
      }),
    );
    const driven = world.supervise((it) =>
      it.afterTriage({
        targetId: TARGET,
        intentId: INTENT,
        ...world.placement,
      }),
    );
    await reading(world);
    const stopped = await world.supervise((it) => it.stop(started.attemptId));
    expect(stopped).toMatchObject({ targetId: TARGET, status: "succeeded" });
    await driven;
    const ended = await world.over();
    expect(ended.intent.status).toBe("open");
    expect(ended.attempts).toHaveLength(1);
    expect(ended.attempts[0]?.checked).toBeNull();
  });
});
