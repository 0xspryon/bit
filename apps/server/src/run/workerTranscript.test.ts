/**
 * What the worker evaluator reads of one attempt (round workerfb1): all the worker did on its
 * question, a part before a pause included, with a note where it was resumed.
 */
import { describe, expect, test } from "bun:test";

import type { MessageEntry, MessagePart } from "../harness/agentHarness";
import { evaluatedAttempt } from "./workerTranscript";

const entry = (
  type: string,
  text: string,
  parts: readonly MessagePart[] = [],
): MessageEntry => ({
  type,
  text,
  error: undefined,
  parts,
  model: undefined,
  at: undefined,
});
const called = (tool: string, callId: string): MessageEntry =>
  entry("assistant", "", [{ _tag: "toolCall", tool, callId, input: "{}" }]);
const came = (callId: string, output: string): MessageEntry =>
  entry("user", "", [
    { _tag: "toolResult", callId, tool: undefined, output, failed: false },
  ]);

const system = entry("system", "You are a worker.");
const before = [
  called("read_task", "c1"),
  came("c1", "THE TASK"),
  called("send_request", "c2"),
  came("c2", "409 already used"),
];
const after = [
  entry("user", "Go on with your test."),
  called("end_attempt", "c3"),
];
const NOTE = "[bit notes] The worker was paused here";

const read = (
  entries: readonly MessageEntry[],
  own: readonly MessageEntry[],
  systemPrompt?: string,
) =>
  evaluatedAttempt({
    entries,
    own,
    attemptId: "att_1",
    stops: [],
    systemPrompt,
    task: "Its question: does it apply twice?",
  });
const at = (lines: readonly string[], words: string): number =>
  lines.findIndex((line) => line.includes(words));

describe("a worker that was resumed", () => {
  for (const again of [false, true])
    test(`what it tested before the pause is read, then the note, then the rest${again ? ", also when it read its task again" : ""}`, () => {
      const own = again
        ? [
            ...after.slice(0, 1),
            called("read_task", "c4"),
            came("c4", "THE TASK"),
            ...after.slice(1),
          ]
        : after;
      const lines = read([system, ...before, ...own], own);
      const marks = [
        "You are a worker.",
        "THE TASK",
        "409 already used",
        NOTE,
        "Go on with your test.",
        "end_attempt",
      ].map((words) => at(lines, words));
      expect(marks).not.toContain(-1);
      expect(marks).toEqual([...marks].sort((a, b) => a - b));
      expect(lines.filter((line) => line.includes(NOTE))).toHaveLength(1);
      expect(at(lines, "it never read its task")).toBe(-1);
    });

  test("what came after its own part is another attempt's, and is not in it", () => {
    const own = before;
    const lines = read([system, ...before, ...after], own);
    expect(at(lines, "409 already used")).toBeGreaterThan(-1);
    expect(at(lines, "Go on with your test.")).toBe(-1);
  });
});

test("a worker that was never paused has no note, on either harness", () => {
  const own = [...before, ...after];
  expect(at(read([system, ...own], own), NOTE)).toBe(-1);
  expect(at(read(own, own, "You are a worker."), NOTE)).toBe(-1);
});

test("one cut off before it read its task is given the question", () => {
  const own = after.slice(0, 1);
  expect(at(read([system, ...own], own), "it never read its task")).toBe(1);
});
