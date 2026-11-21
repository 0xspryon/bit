import { describe, expect, test } from "bun:test";

import { roundOpeningSection } from "./catalogue";
import { STEER_PROMPT_MARKER, queuedSteersText } from "./round";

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
