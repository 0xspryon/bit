/** The Facts page's words (findings loop F2): who saved a fact, and what a search keeps. */
import { describe, expect, test } from "bun:test";

import type { FactAgentView, FactView } from "@bit/contracts";

import {
  agentName,
  agentNameCapital,
  approvalWords,
  factStart,
  matchingFacts,
  savedBy,
  savedByNames,
} from "../src/lib/factsText";

const agent = (over: Partial<FactAgentView>): FactAgentView => ({
  role: "worker",
  goalId: "g",
  goalTitle: "Account isolation",
  intentId: "i",
  intentQuestion: "Can an admin void an invoice?",
  attemptId: "a",
  attemptNumber: 1,
  workerNumber: 3,
  attemptRunning: false,
  harness: "pi",
  harnessSessionId: null,
  ...over,
});

const fact = (over: Partial<FactView>): FactView => ({
  id: "f",
  status: "approved",
  body: "The tenant is the X-Org header.",
  agent: null,
  why: null,
  source: null,
  createdAt: 1,
  approvedAt: 1,
  approvedWithEdits: false,
  editedAt: null,
  ...over,
});

describe("who saved several facts (F2 review 1, N3)", () => {
  const by = (over: Partial<FactAgentView>) => fact({ agent: agent(over) });

  test("two workers that are both Worker 1, on two intents, are two names, each with its intent", () => {
    expect(
      savedByNames([
        by({
          workerNumber: 1,
          attemptId: "a1",
          intentQuestion: "Is it rate limited?",
        }),
        by({
          workerNumber: 1,
          attemptId: "a2",
          intentQuestion: "Can an admin void an invoice?",
        }),
      ]),
    ).toEqual([
      "Worker 1 on “Is it rate limited?”",
      "Worker 1 on “Can an admin void an invoice?”",
    ]);
  });

  test("two attempts as the same worker of one intent are told apart by their attempt; one attempt's several facts are one name", () => {
    expect(
      savedByNames([
        by({ workerNumber: 1, attemptId: "a1", attemptNumber: 1 }),
        by({ workerNumber: 1, attemptId: "a1", attemptNumber: 1 }),
        by({ workerNumber: 1, attemptId: "a3", attemptNumber: 3 }),
      ]),
    ).toEqual([
      "Worker 3 on “Can an admin void an invoice?”".replace(
        "Worker 3",
        "Worker 1",
      ) + ", attempt 1",
      "Worker 1 on “Can an admin void an invoice?”, attempt 3",
    ]);
  });

  test("two intents whose questions start alike, each on its first attempt, are told apart by the end of their intent's id (found live)", () => {
    const question =
      "The target is a harmless local lab the operator runs. Find out whether";
    expect(
      savedByNames([
        by({
          workerNumber: 1,
          attemptId: "a1",
          attemptNumber: 1,
          intentId: "int_1a22e733da5001S13vlRE7tPoV",
          intentQuestion: `${question} A.`,
        }),
        by({
          workerNumber: 1,
          attemptId: "a2",
          attemptNumber: 1,
          intentId: "int_1a22e7cdc40001sBYhhL7YCELP",
          intentQuestion: `${question} B.`,
        }),
      ]),
    ).toEqual([
      "Worker 1 on “The target is a harmless local lab the o…”, attempt 1 (intent …E7tPoV)",
      "Worker 1 on “The target is a harmless local lab the o…”, attempt 1 (intent …7YCELP)",
    ]);
  });

  test("a long question is cut, an intent without one is named by its id, and the other agents and the operator keep their names", () => {
    expect(
      savedByNames([
        by({
          attemptId: "a1",
          intentQuestion:
            "Can one account list another account's invoices through the export endpoint?",
        }),
        by({ attemptId: "a2", intentQuestion: null, intentId: "int_9" }),
        by({ role: "main", attemptId: null, harnessSessionId: "s1" }),
        by({ role: "main", attemptId: null, harnessSessionId: "s1" }),
        by({ role: "goal", attemptId: null, harnessSessionId: "s2" }),
        fact({}),
        fact({ id: "g" }),
      ]),
    ).toEqual([
      "Worker 3 on “Can one account list another account's i…”",
      "Worker 3 on “int_9”",
      "The planner",
      "The goal agent",
      "you",
    ]);
  });
});

describe("who saved a fact", () => {
  test("each role has its name, and a worker its place in the chain when it has one", () => {
    expect(agentName(agent({}))).toBe("Worker 3");
    expect(agentName(agent({ workerNumber: null }))).toBe("a worker");
    expect(agentName(agent({ role: "main" }))).toBe("the planner");
    expect(agentName(agent({ role: "challenger" }))).toBe("a challenger");
    expect(agentName(agent({ role: "goal" }))).toBe("the goal agent");
    expect(agentNameCapital(agent({ role: "goal" }))).toBe("The goal agent");
    expect(agentNameCapital(agent({}))).toBe("Worker 3");
  });

  test("the operator's fact is written by you; an agent's is saved by it and approved by you", () => {
    expect(savedBy(fact({}))).toBe("Written by you");
    expect(savedBy(fact({ agent: agent({}) }))).toBe("Saved by Worker 3");
    expect(approvalWords(fact({}))).toBe("approved by you");
    expect(approvalWords(fact({ approvedWithEdits: true }))).toBe(
      "approved by you, with your edits",
    );
  });
});

describe("quoting and searching", () => {
  test("a dialog quotes the start of a fact on one line", () => {
    expect(factStart("Short.\n  Two lines.")).toBe("Short. Two lines.");
    expect(factStart("x".repeat(200), 10)).toBe(`${"x".repeat(10)}…`);
  });

  test("a search keeps the facts holding every word, in the body, the reason, the source or who saved it", () => {
    const facts = [
      fact({ id: "1" }),
      fact({
        id: "2",
        body: "Amounts are in cents.",
        why: "A 400 on decimals.",
        source: { observationId: "obs_212", goalId: "g", intentId: "i" },
        agent: agent({}),
      }),
    ];
    const ids = (query: string) =>
      matchingFacts(facts, query).map((each) => each.id);
    expect(ids("")).toEqual(["1", "2"]);
    expect(ids("  ")).toEqual(["1", "2"]);
    expect(ids("TENANT header")).toEqual(["1"]);
    expect(ids("cents decimals")).toEqual(["2"]);
    expect(ids("obs_212")).toEqual(["2"]);
    expect(ids("worker 3")).toEqual(["2"]);
    expect(ids("written by you")).toEqual(["1"]);
    expect(ids("account isolation void")).toEqual(["2"]);
    expect(ids("tenant cents")).toEqual([]);
  });
});
