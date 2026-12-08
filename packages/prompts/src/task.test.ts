/** A worker's and the goal agent's task bodies, and an intent's one line. */
import { describe, expect, test } from "bun:test";

import {
  INTENT_LINE_QUESTION_MAX,
  goalTaskBody,
  intentShortLine,
  rankIntents,
  neighboursLeftOutLine,
  workerTaskBody,
} from "./task";

const GOAL = { id: "goal-1", objective: "Orders are private.", status: "open" };
const INTENT = {
  id: "intent-1",
  question: "Can one shopper read another's order?",
  status: "claimed",
  anchored_to: [],
};

describe("a worker's task", () => {
  test("its entries, in order: the role, the goal, the intent, the briefing and the graph — nothing tells it to read before its first step (Follow-ups E: the pulled arm is gone)", () => {
    expect(
      Object.keys(
        workerTaskBody({
          goal: GOAL,
          intent: INTENT,
          briefing: "the briefing",
          neighbours: [],
        }),
      ),
    ).toEqual(["role", "goal", "intent", "briefing", "graph"]);
  });
});

describe("an intent's one line (ST3c fix 1, RV-9)", () => {
  test("id, kind, status, its first node with how many more, and the question on one line, cut at a word", () => {
    const question = `Does the cart\n  trust ${"the client-sent price field ".repeat(10)}?`;
    const line = intentShortLine({
      id: "int-3",
      kind: "finding",
      status: "open",
      nodes: ["POST shop.test/cart", "GET shop.test/cart/{id}"],
      question,
      heldOpen: true,
    });
    expect(
      line.startsWith(
        "- int-3 · finding · open · POST shop.test/cart (+1 more) · held open: triage pending · Does the cart trust the client-sent",
      ),
    ).toBe(true);
    expect(line.endsWith("…")).toBe(true);
    expect(line).not.toContain("\n");
    const cut = line.slice(line.indexOf("Does the cart"));
    expect(Array.from(cut).length).toBeLessThanOrEqual(
      INTENT_LINE_QUESTION_MAX + 1,
    );
    // No node and no kind: an exploration intent, and nothing in place of the node.
    expect(
      intentShortLine({
        id: "int-4",
        status: "completed_negative",
        question: "Short?",
      }),
    ).toBe("- int-4 · exploration · completed_negative · Short?");
  });

  test("open ones first — proposed, open, claimed — then the rest, newest first within each", () => {
    const ranked = rankIntents([
      { id: "a", status: "completed_negative" },
      { id: "b", status: "open" },
      { id: "c", status: "rejected" },
      { id: "d", status: "claimed" },
      { id: "e", status: "proposed" },
      { id: "f", status: "closed_by_planner" },
    ]);
    expect(ranked.map((intent) => intent.id)).toEqual([
      "e",
      "d",
      "b",
      "f",
      "c",
      "a",
    ]);
  });

  test("a goal agent's task counts what it left out, and says nothing when it left nothing out", () => {
    const whole = goalTaskBody({
      targetName: "shop",
      goal: GOAL,
      intents: ["- int-1 · exploration · open · Q?"],
      notListed: 0,
    });
    expect(whole.graph).toEqual({
      intents: ["- int-1 · exploration · open · Q?"],
    });
    const cut = goalTaskBody({
      targetName: "shop",
      goal: GOAL,
      intents: [],
      notListed: 3,
    });
    expect(cut.graph).toEqual({
      intents: [],
      not_listed:
        "… 3 more intents are not listed here, so that this task reaches you in one piece: list_intents lists them with their state, oldest first, a page at a time — call it again with after set to the cursor each page answers until remaining is 0. A planner passes include_finished: true for the finished ones too.",
    });
  });

  test("a worker's neighbours, when cut, count the rest and say no read of the worker's lists them (ST4b, item 2)", () => {
    expect(neighboursLeftOutLine(1)).toBe(
      "… 1 more of this goal's intents is not listed here, so that this task reaches you in one piece. They are other workers' work, listed for orientation: those on your intent's nodes come first, and no read of yours lists the rest.",
    );
    expect(neighboursLeftOutLine(4)).toContain(
      "… 4 more of this goal's intents are not listed here",
    );
  });
});
