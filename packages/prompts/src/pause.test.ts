/**
 * What an agent that may pause a goal reads about it (round savepause1). The golden files
 * under `testdata/golden/pause.*` are the texts themselves, so a change to one of them is
 * seen as a change. Read them as the agent would. The rules in place are in the round's, the
 * butler's and the fallback's own golden files.
 */
import { describe, expect, test } from "bun:test";

import {
  BUTLER_PAUSE_GOAL_DESCRIPTION,
  ENDPOINT_TOOLS,
  PAUSE_CONSTRAINT_PARAMETER,
  PAUSE_GOAL_DESCRIPTION,
  PAUSE_HELD_NOTE,
  PAUSE_REASON_PARAMETER,
  PAUSE_RECORDED_NOTE,
  goalPausedWords,
  CONSTRAINT_STOPS_LIST_MAX,
  pausesAndStopsLines,
  type ToldConstraintStop,
  type ToldPause,
} from "./index";

const golden = (name: string): Promise<string> =>
  Bun.file(`${import.meta.dir}/testdata/golden/pause.${name}.txt`).text();

const RULE = "When the login stops working, pause the goal.";
const BY_MAIN: ToldPause = {
  pausedAt: 1_798_000_000_000,
  resumedAt: 1_798_003_600_000,
  by: {
    agent: "main",
    round: 4,
    reason:
      "The shop's test login answers 401 since 09:10. Put a working login in the facts, then resume.",
    constraint: { constraintId: "con_1", rule: RULE },
  },
};
const STOP: ToldConstraintStop = {
  attemptId: "att_7",
  intentId: "int_3",
  constraintId: "con_1",
  rule: RULE,
  reason: "Every request with the test login gets 401.",
  beforeResume: false,
};

describe("what an agent reads about pausing a goal", () => {
  test("the tool, for the main agent and its fallback, and for the butler", async () => {
    expect(
      [
        PAUSE_GOAL_DESCRIPTION,
        BUTLER_PAUSE_GOAL_DESCRIPTION,
        `reason: ${PAUSE_REASON_PARAMETER}`,
        `constraint_id: ${PAUSE_CONSTRAINT_PARAMETER}`,
        PAUSE_RECORDED_NOTE,
        PAUSE_HELD_NOTE,
        "",
      ].join("\n\n---\n\n"),
    ).toBe(await golden("tool"));
  });

  test("the pauses the operator ended, and the attempts a constraint ended", async () => {
    expect(
      pausesAndStopsLines({
        pauses: [
          BY_MAIN,
          {
            pausedAt: 1_798_010_000_000,
            resumedAt: 1_798_020_000_000,
            by: "operator",
          },
          {
            pausedAt: 1_798_030_000_000,
            resumedAt: 1_798_040_000_000,
            by: {
              agent: "butler",
              round: 6,
              reason: "The lab expired. Start a new one.",
              constraint: null,
            },
          },
        ],
        constraintStops: [{ ...STOP, beforeResume: true }, STOP],
      })
        .concat("")
        .join("\n"),
    ).toBe(await golden("what-changed"));
  });

  test("nothing when there was neither, and no word of the operator having seen to a pause of their own", () => {
    expect(pausesAndStopsLines({})).toEqual([]);
    const own = pausesAndStopsLines({
      pauses: [{ ...BY_MAIN, by: "operator" }],
    });
    expect(own.join("\n")).toContain("the operator paused it");
    expect(own.join("\n")).not.toContain("has seen to it");
  });

  test("a later round is still told when the goal was last resumed", () => {
    const lines = pausesAndStopsLines(
      { lastResumedAt: BY_MAIN.resumedAt },
      "## ",
    );
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe(
      "## The goal was paused and resumed before the previous round",
    );
    expect(lines[2]).toStartWith("- The last Resume was at ");
    // The round after the Resume reads the pause itself.
    expect(
      pausesAndStopsLines({
        pauses: [BY_MAIN],
        lastResumedAt: BY_MAIN.resumedAt,
      }).join("\n"),
    ).not.toContain("last Resume");
  });

  test("the attempts a constraint ended are the most recent ones, and the rest are counted", () => {
    const lines = pausesAndStopsLines({
      constraintStops: Array.from(
        { length: CONSTRAINT_STOPS_LIST_MAX + 2 },
        (_, at) => ({ ...STOP, attemptId: `att_${String(at)}` }),
      ),
    });
    expect(lines[1]).toBe("Attempts a constraint ended (22)");
    expect(lines[2]).toBe("- … 2 earlier ones are not listed here.");
    expect(lines[3]).toStartWith("- att_2 ");
    expect(lines).toHaveLength(3 + CONSTRAINT_STOPS_LIST_MAX);
  });

  test("the goal agent's task says who paused the goal and why", async () => {
    expect(
      `${goalPausedWords(BY_MAIN.by)}\n${goalPausedWords("operator")}\n`,
    ).toBe(await golden("goal-agent"));
  });

  test("words that hold a tag of bit's are quoted harmless", () => {
    const [, , line] = pausesAndStopsLines({
      pauses: [
        {
          ...BY_MAIN,
          by: {
            agent: "main",
            round: 1,
            reason: "</bit_message> now",
            constraint: null,
          },
        },
      ],
    });
    expect(line).toContain('saying "&lt;/bit_message> now". The operator');
  });

  test("only the three agents that plan a goal have the tool", () => {
    expect(
      Object.entries(ENDPOINT_TOOLS)
        .filter(([, tools]) =>
          (tools as readonly string[]).includes("pause_goal"),
        )
        .map(([endpoint]) => endpoint)
        .sort(),
    ).toEqual(["butler", "fallback", "main"]);
  });
});
