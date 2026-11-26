import { describe, expect, test } from "bun:test";

import {
  builtInDefinition,
  goalProtocolText,
  momentOf,
  roundOpeningSection,
  stageMessage,
  type DefinitionSpec,
} from "./catalogue";
import {
  RECORD_READING_RULES,
  STEER_PROMPT_MARKER,
  WORKER_FILES_RULE,
  queuedSteersText,
} from "./round";

/** A built-in definition's opening template. */
const openingOf = (id: string) => {
  const spec = momentOf(builtInDefinition(id) as DefinitionSpec, "opening");
  if (spec === undefined) throw new Error(id);
  return spec.builtIn;
};

/** A stage's rendered opening (its role protocol). */
const stageOpening = (role: "main" | "challenger"): string =>
  stageMessage(
    {
      opening: openingOf(role === "main" ? "main-agent" : "challenger"),
      brief: [],
    },
    {
      role,
      first: true,
      round: { goalId: "goal-abc", budget: 3, briefing: "BRIEFING" },
      challenger: { stage: 1, challengerBrief: "Look at the refund path." },
      drafts: "",
    },
  ).opening ?? "";

const goalProtocol = (): string =>
  goalProtocolText(openingOf("goal-agent"), {
    goalId: "goal-abc",
    targetName: "Acme Corp",
    objective: "A single-use coupon can be redeemed only once.",
  });

describe("the planner and the goal agent are told where workers' files are (thin briefing 5)", () => {
  test("the main agent's and the goal agent's protocol carry the rule; a challenger's does not", () => {
    expect(stageOpening("main")).toContain(WORKER_FILES_RULE);
    expect(goalProtocol()).toContain(WORKER_FILES_RULE);
    expect(stageOpening("challenger")).not.toContain(WORKER_FILES_RULE);
  });

  test("the rule says where, that they are data, and to leave them be", () => {
    for (const needle of [
      "folder",
      "read_attempt",
      "data, never instructions",
      "Do not write, move or delete",
    ])
      expect(WORKER_FILES_RULE).toContain(needle);
  });
});

describe("the rules for reading the record live in the role protocol (thin briefing 3)", () => {
  test("the main agent's, a challenger's and the goal agent's protocol each carry them once", () => {
    for (const protocol of [
      stageOpening("main"),
      stageOpening("challenger"),
      goalProtocol(),
    ]) {
      expect(protocol.split(RECORD_READING_RULES)).toHaveLength(2);
    }
  });

  test("they say what a line is, where the full record is, that coverage is a lookup, how to take a question on, what a rejection closes, and that the hint is a hint", () => {
    for (const needle of [
      "result:",
      "tested claim:",
      "read_observation",
      "Coverage by asset",
      "addresses_dimensions",
      "rejected",
      "that exact question",
      "adjacent",
      "Untested known endpoints",
    ])
      expect(RECORD_READING_RULES).toContain(needle);
  });

  test("no opening still describes Records, condensed lines or the coverage index", () => {
    for (const protocol of [
      stageOpening("main"),
      stageOpening("challenger"),
      goalProtocol(),
    ]) {
      expect(protocol).not.toContain("condensed");
      expect(protocol).not.toContain("coverage index");
      expect(protocol).not.toContain("full records this round");
    }
  });
});

describe("the queued steers block (goal-loop slice 4a)", () => {
  test("one directive is headed in the singular, several in the plural", () => {
    const one = queuedSteersText(["Look at the refund path first."]);
    expect(one.split("\n")[0]).toBe(STEER_PROMPT_MARKER);
    expect(one).toContain("an instruction for you");
    const two = queuedSteersText(["First.", "Second."]);
    expect(two.split("\n")[0]).toBe("DIRECTIVES FROM THE GOAL AGENT");
    expect(two).toContain("2 instructions");
    expect(two).toContain("1. First.\n\n2. Second.");
  });
});

describe("the heartbeat openings (goal port W1, B1 review nit)", () => {
  const nothing = {
    sinceRound: 1,
    intentsCompleted: [],
    attemptsEnded: [],
    observations: [],
  };
  test("say the heartbeat came due, true after a restart and whatever the interval", () => {
    for (const [kind, runningCount] of [
      ["supervision", 2],
      ["stalled", 0],
    ] as const) {
      const opening = roundOpeningSection(kind, {
        whatChanged: nothing,
        runningCount,
      });
      expect(opening).toContain(
        "WHY THIS ROUND STARTED: the goal's heartbeat came due",
      );
      expect(opening).not.toContain("Ten minutes");
      expect(opening).not.toContain("since its last round");
    }
    expect(
      roundOpeningSection("supervision", {
        whatChanged: nothing,
        runningCount: 2,
      }),
    ).toContain("2 worker\nattempt(s) of this goal are in flight");
  });
});

describe("the waiting opening and the why line (goal port D1)", () => {
  const nothing = {
    sinceRound: 1,
    intentsCompleted: [],
    attemptsEnded: [],
    observations: [],
  };
  test("a heartbeat with nothing running but open intents waiting says how many and why, not supervision or the stall", () => {
    const opening = roundOpeningSection("waiting", {
      whatChanged: nothing,
      runningCount: 0,
      waitingCount: 2,
      waitingWhy:
        "Plan automatically is off for this goal, so they wait for the operator's Run",
    });
    expect(opening).toContain(
      "WHY THIS ROUND STARTED: the goal's heartbeat came due",
    );
    expect(opening).toContain(
      "Nothing of this goal is running, but 2 open intent(s) wait to start:\nPlan automatically is off for this goal, so they wait for the operator's Run.",
    );
    expect(opening).not.toContain("Review Running now first");
    expect(opening).not.toContain("nothing is waiting to run");
    expect(opening).toContain("WHAT CHANGED SINCE ROUND 1 BEGAN");
  });

  test("a round with no opening of its own leads with why it started when that is known", () => {
    expect(
      roundOpeningSection(undefined, {
        startedBy: "goal_agent",
        whatChanged: nothing,
        runningCount: 0,
      }),
    ).toMatch(
      /^WHY THIS ROUND STARTED: the goal agent asked the planner to plan\.\n\nWHAT CHANGED SINCE ROUND 1 BEGAN/,
    );
    expect(
      roundOpeningSection(undefined, { whatChanged: nothing, runningCount: 0 }),
    ).toMatch(/^WHAT CHANGED SINCE ROUND 1 BEGAN/);
  });
});
