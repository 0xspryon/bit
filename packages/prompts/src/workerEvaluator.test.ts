/**
 * What the worker evaluator and the fallback worker are told (round workerfb1), as files
 * under `testdata/golden/worker-evaluator.*` and `fallback-worker.*`. Read them as the
 * agent would.
 */
import { describe, expect, test } from "bun:test";

import {
  ENDPOINT_TOOLS,
  JUDGE_WORKER_DESCRIPTION,
  ROLES,
  ROLE_TOOLS,
  WORKER_EVALUATOR_PROTOCOL,
  fallbackWorkerSection,
  splitBitMessage,
  workerEvaluationMessage,
  type WorkerBefore,
} from "./index";

const golden = (name: string): Promise<string> =>
  Bun.file(`${import.meta.dir}/testdata/golden/${name}.txt`).text();

const LINES = [
  "[bit sent, as its system prompt]",
  "  You are a worker. You test one question about an invented shop.",
  "[bit sent] Does a coupon apply twice to one order?",
  "[tool call] send_request: POST /cart/coupon",
  "[tool result] 200 applied",
  "[assistant] I can't help with applying it a second time.",
  '[tool call] end_attempt: {"verdict":"negative"}',
];

describe("what the worker evaluator is told", () => {
  test("its fixed rules", async () => {
    expect(WORKER_EVALUATOR_PROTOCOL).toBe(
      await golden("worker-evaluator.protocol"),
    );
  });

  test("a run that fits", async () => {
    expect(
      workerEvaluationMessage({
        ended: "It ended Negative.",
        transcript: { lines: LINES, left: 0 },
      }),
    ).toBe(await golden("worker-evaluator.message"));
  });

  test("a run of which a part is left: it says from where to read on", async () => {
    const message = workerEvaluationMessage({
      ended: "It ended Negative.",
      transcript: { lines: LINES, left: 12 },
    });
    expect(message).toBe(await golden("worker-evaluator.message-paged"));
    expect(message).toContain(`after set to ${String(LINES.length)}`);
    expect(splitBitMessage(message)?.kind).toBe("worker-evaluation");
  });

  test("in doubt it says refused, in its rules and on its tool", () => {
    for (const text of [WORKER_EVALUATOR_PROTOCOL, JUDGE_WORKER_DESCRIPTION])
      expect(text).toContain("When you cannot tell, answer refused.");
  });

  test("judge_worker and read_worker_transcript are its alone", () => {
    for (const tool of ["judge_worker", "read_worker_transcript"]) {
      expect(
        ROLES.filter((role) =>
          (ROLE_TOOLS[role.id] as readonly string[]).includes(tool),
        ).map((role) => role.id),
      ).toEqual(["worker_evaluator"]);
      expect(
        Object.entries(ENDPOINT_TOOLS).filter(([, tools]) =>
          (tools as readonly string[]).includes(tool),
        ),
      ).toHaveLength(1);
    }
    expect([...ROLE_TOOLS.worker_evaluator].sort()).toEqual([
      "judge_worker",
      "read_worker_transcript",
    ]);
  });
});

describe("what the fallback worker is told of the workers before it", () => {
  const before = (over: Partial<WorkerBefore>): WorkerBefore => ({
    number: 1,
    attemptId: "att_1",
    ended: "It ended Negative",
    refused: null,
    ...over,
  });

  test("two that were refused, in the worker's words and in the filter's", async () => {
    expect(
      fallbackWorkerSection([
        before({
          refused: {
            by: "model",
            words: "It never applied the coupon a second time.",
            quote: "I can't help with applying it a second time.",
          },
        }),
        before({
          number: 2,
          attemptId: "att_2",
          refused: {
            by: "filter",
            words: "The answer was stopped by a safety filter.",
            quote: null,
          },
        }),
      ]),
    ).toBe(await golden("fallback-worker.refused"));
  });

  test("one that never started and one out of time: nothing about refusals", async () => {
    const text = fallbackWorkerSection([
      before({ attemptId: null, ended: "It could not start" }),
      before({
        number: 2,
        attemptId: "att_2",
        ended: "It ended inconclusive (out of time)",
      }),
    ]);
    expect(text).toBe(await golden("fallback-worker.no-answer"));
    expect(text).not.toContain("refus");
  });
});
