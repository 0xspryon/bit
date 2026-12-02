/**
 * What `bit_read_task` returns to a worker that pulls its observations (surface tree ST2):
 * the pointer at the top of its task, word for word. Every other test compares a task with
 * {@link WORKER_READ_FIRST} itself, which holds where the sentence is and not what it says
 * (ST2 review 2, N1).
 */
import { describe, expect, test } from "bun:test";

import { WORKER_READ_FIRST, workerTaskBody } from "./task";

const GOAL = { id: "goal-1", objective: "Orders are private.", status: "open" };
const INTENT = {
  id: "intent-1",
  question: "Can one shopper read another's order?",
  status: "claimed",
  anchored_to: [],
};

describe("a pulled worker's task", () => {
  test("read_first says which two reads to make for each node, and to make them this first time without since, because a cursor returns only what is new", () => {
    expect(WORKER_READ_FIRST).toBe(
      "bit hands you no earlier observations of this goal: you read them yourself. Before the first step of the task below, for each path in nodes, call read_node_observations(path), then read_ancestor_observations(path) — this first time without since, so you get everything a node holds: a read with a cursor returns only what is new. Your instructions say the rest, under READ WHAT IS ALREADY RECORDED.",
    );
  });

  test("read_first is the task's first entry after the role, with the intent's nodes; a task with no nodes, or pushed, has none", () => {
    const pulled = workerTaskBody({
      goal: GOAL,
      intent: INTENT,
      briefing: "the briefing",
      neighbours: [],
      readFirst: ["shop.test:8080", "GET shop.test:8080/api/orders/{id}"],
    });
    expect(Object.keys(pulled)).toEqual([
      "role",
      "read_first",
      "goal",
      "intent",
      "briefing",
      "graph",
    ]);
    expect((pulled as { read_first?: unknown }).read_first).toEqual({
      what: WORKER_READ_FIRST,
      nodes: ["shop.test:8080", "GET shop.test:8080/api/orders/{id}"],
    });
    for (const readFirst of [undefined, []])
      expect(
        Object.keys(
          workerTaskBody({
            goal: GOAL,
            intent: INTENT,
            briefing: "the briefing",
            neighbours: [],
            readFirst,
          }),
        ),
      ).toEqual(["role", "goal", "intent", "briefing", "graph"]);
  });
});
