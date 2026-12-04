/** The Facts page's words (findings loop F2): who saved a fact, and what a search keeps. */
import { describe, expect, test } from "bun:test";

import type { FactAgentView, FactView } from "@bit/contracts";

import {
  agentName,
  approvalWords,
  factNodeOf,
  factStart,
  matchingFacts,
  matchingGroups,
  savedBy,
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
  body: "The tenant is the X-Org header.",
  nodePath: null,
  contradicted: null,
  agent: null,
  why: null,
  source: null,
  createdAt: 1,
  approvedAt: 1,
  approvedWithEdits: false,
  editedAt: null,
  ...over,
});

describe("who saved a fact", () => {
  test("each role has its name, and a worker its place in the chain when it has one", () => {
    expect(agentName(agent({}))).toBe("Worker 3");
    expect(agentName(agent({ workerNumber: null }))).toBe("a worker");
    expect(agentName(agent({ role: "main" }))).toBe("the planner");
    expect(agentName(agent({ role: "challenger" }))).toBe("a challenger");
    expect(agentName(agent({ role: "goal" }))).toBe("the goal agent");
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

describe("facts by node (surface tree ST4)", () => {
  const groups = [
    { nodePath: null, facts: [fact({ id: "w" })] },
    {
      nodePath: "shop.test:8080/api/users",
      facts: [
        fact({
          id: "u",
          body: "Users are numbered.",
          nodePath: "shop.test:8080/api/users",
        }),
        fact({
          id: "m",
          body: "Ids are sequential.",
          nodePath: "shop.test:8080/api/users",
          contradicted: {
            attemptId: "att_9",
            intentId: "int_2",
            goalId: "g",
            goalTitle: "Account isolation",
            reason: "User 7 has a UUID.",
            at: 5,
          },
        }),
      ],
    },
  ];
  const kept = (query: string) =>
    matchingGroups(groups, query).map((group) => [
      group.nodePath,
      group.facts.map((each) => each.id),
    ]);

  test("a search reads the node and the mark, and drops a node none of whose facts match", () => {
    expect(kept("")).toEqual([
      [null, ["w"]],
      ["shop.test:8080/api/users", ["u", "m"]],
    ]);
    expect(kept("api/users")).toEqual([
      ["shop.test:8080/api/users", ["u", "m"]],
    ]);
    expect(kept("contradicted uuid")).toEqual([
      ["shop.test:8080/api/users", ["m"]],
    ]);
    expect(kept("tenant")).toEqual([[null, ["w"]]]);
  });

  test("a blank node field is the whole target", () => {
    expect(factNodeOf("   ")).toBeNull();
    expect(factNodeOf(" shop.test:8080 ")).toBe("shop.test:8080");
  });
});
