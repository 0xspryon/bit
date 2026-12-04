/**
 * The words of the Constraints page (surface tree ST3b-2): pure, so each sentence the page
 * says is held here once.
 */
import { describe, expect, test } from "bun:test";

import type { ConstraintView } from "@bit/contracts";

import {
  approvalNote,
  decisionWords,
  duplicateReason,
  editNote,
  endConstraintWords,
  matchingGroups,
  nodeChoices,
  proposedBy,
  ruleStart,
  waitingReason,
  withButlerWords,
} from "../src/lib/constraintsText";

const AT = 1_795_000_000_000;

const constraint = (over: Partial<ConstraintView> = {}): ConstraintView => ({
  id: "con_1",
  kind: "behavioural",
  status: "approved",
  rule: "A 429 means wait 10 seconds.",
  why: null,
  nodePath: "shop.test:8080",
  proposer: null,
  evidence: [],
  remark: null,
  sentBy: null,
  duplicateOf: null,
  decidedBy: "operator",
  decidedAt: AT,
  createdAt: AT,
  editedAt: null,
  blocked: [],
  runningReached: 0,
  ...over,
});

const proposer = {
  goalId: "goal_1",
  goalTitle: "Rate limits",
  intentId: "int_1",
  intentQuestion: "Can one account read another's orders?",
  attemptId: "att_1",
  attemptNumber: 2,
  harness: "claude-main",
  model: "claude-haiku-4-5",
};

describe("who proposed a constraint and how it was decided", () => {
  test("the operator's rule is written by them; a worker's names its model as its instance's catalogue labels it", () => {
    expect(proposedBy(constraint(), [])).toBe("Written by you");
    expect(proposedBy(constraint({ proposer }), [])).toBe(
      "Proposed by worker claude-haiku-4-5",
    );
    expect(
      proposedBy(constraint({ proposer: { ...proposer, model: null } }), []),
    ).toBe("Proposed by a worker");
    expect(decisionWords(constraint({ decidedBy: "butler" }))).toBe(
      "approved by the butler",
    );
    expect(decisionWords(constraint())).toBe("approved by you");
  });

  test("a waiting rule says why it waits: a duplicate, a policy rule, or a rule the butler was not sure of", () => {
    expect(
      waitingReason(
        constraint({
          duplicateOf: {
            id: "con_0",
            rule: "x",
            nodePath: null,
            decidedBy: "butler",
            decidedAt: AT,
          },
        }),
      ),
    ).toBe(
      "The butler judged this a duplicate of an approved rule and marked it for you to discard.",
    );
    expect(waitingReason(constraint({ kind: "policy" }))).toBe(
      "Sent to you because it is a policy rule: only you approve those.",
    );
    expect(waitingReason(constraint())).toBe(
      "The butler sent it to you to decide.",
    );
    // A goal's end before its butler judged it is not the butler's doing (ST3c, L6),
    // whatever else the rule is.
    expect(
      waitingReason(constraint({ sentBy: "goal_end", kind: "policy" })),
    ).toBe(
      "Its goal ended before its butler judged it, so it came to you to decide.",
    );
    expect(waitingReason(constraint({ sentBy: "butler" }))).toBe(
      "The butler sent it to you to decide.",
    );
    expect(
      duplicateReason(
        constraint({
          duplicateOf: {
            id: "con_0",
            rule: "x",
            nodePath: null,
            decidedBy: null,
            decidedAt: null,
          },
        }),
      ),
    ).toBe("A duplicate of approved constraint con_0.");
  });
});

describe("what a write does, in a sentence", () => {
  test("approving names the node and how many running workers are steered", () => {
    expect(
      approvalNote(
        constraint({ nodePath: "shop.test:8080/admin", runningReached: 1 }),
      ),
    ).toBe(
      "Approving it gives it to every agent on shop.test:8080/admin and below, and steers the 1 worker running there.",
    );
    expect(
      approvalNote(constraint({ nodePath: null, runningReached: 3 })),
    ).toBe(
      "Approving it gives it to every agent on this target, and steers the 3 workers running there.",
    );
    expect(approvalNote(constraint({ nodePath: null }))).toBe(
      "Approving it gives it to every agent on this target. No worker is running there now.",
    );
    expect(editNote(constraint({ runningReached: 2 }))).toBe(
      "Saving changes what every agent on shop.test:8080 and below is given, and tells the 2 workers running there.",
    );
  });

  test("the butler's share is counted in words, and not at all when it holds none", () => {
    expect(withButlerWords(0)).toBe("");
    expect(withButlerWords(1)).toBe("1 more is with its goal's butler");
    expect(withButlerWords(3)).toBe("3 more are with their goal's butler");
  });

  test("an end blocked by a constraint quotes its rule, or says it was deleted", () => {
    expect(
      endConstraintWords({ id: "con_1", rule: "Never DELETE here." }),
    ).toBe("“Never DELETE here.”");
    expect(endConstraintWords({ id: "con_1", rule: null })).toBe(
      "a deleted constraint",
    );
  });

  test("a dialog quotes the start of a long rule", () => {
    expect(ruleStart("short")).toBe("short");
    expect(ruleStart(`${"a".repeat(200)}`, 10)).toBe(`${"a".repeat(10)}…`);
  });
});

describe("the node field's choices and the search", () => {
  const paths = [
    "shop.test:8080",
    "shop.test:8080/api/users",
    "shop.test:8080/api/users/{id}",
    "GET shop.test:8080/api/users/{id}",
    "shop.test:8080/admin",
  ];

  test("the whole target is always first; then the paths that hold what is typed, in tree order", () => {
    expect(nodeChoices(paths, "api/us").map((each) => each.label)).toEqual([
      "Whole target",
      "shop.test:8080/api/users",
      "shop.test:8080/api/users/{id}",
      "GET shop.test:8080/api/users/{id}",
    ]);
    expect(nodeChoices(paths, "")[0]).toEqual({
      path: null,
      label: "Whole target",
    });
    expect(nodeChoices(paths, "", 2)).toHaveLength(3);
    expect(nodeChoices(paths, "nothing").map((each) => each.label)).toEqual([
      "Whole target",
    ]);
  });

  test("a search keeps the rules that hold every word, and drops a group it empties", () => {
    const groups = [
      {
        nodePath: null,
        constraints: [constraint({ id: "a", rule: "No resets." })],
      },
      {
        nodePath: "shop.test:8080",
        constraints: [
          constraint({ id: "b" }),
          constraint({
            id: "c",
            rule: "Refunds queue.",
            evidence: [{ kind: "request", ref: "1302" }],
          }),
        ],
      },
    ];
    expect(
      matchingGroups(groups, "429 wait", []).map((group) => [
        group.nodePath,
        group.constraints.map((each) => each.id),
      ]),
    ).toEqual([["shop.test:8080", ["b"]]]);
    expect(
      matchingGroups(groups, "1302", []).flatMap((group) =>
        group.constraints.map((each) => each.id),
      ),
    ).toEqual(["c"]);
    expect(matchingGroups(groups, "", [])).toHaveLength(2);
  });
});
