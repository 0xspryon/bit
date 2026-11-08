import { describe, expect, test } from "bun:test";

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
