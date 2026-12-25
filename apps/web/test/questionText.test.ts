/** A question as a row shows it (round intentgroups): what it asks, and the rest to read. */
import { describe, expect, test } from "bun:test";

import {
  matchParts,
  questionBlocks,
  questionParts,
} from "../src/lib/questionText";

const headline = (question: string): string => questionParts(question).headline;

describe("the headline", () => {
  test("ends at the first question mark that a space or the end follows", () => {
    expect(
      questionParts("Can Bob read it? First sign in as Alice. Then as Bob."),
    ).toEqual({
      headline: "Can Bob read it?",
      rest: "First sign in as Alice. Then as Bob.",
    });
    expect(questionParts("Can Bob read it?")).toEqual({
      headline: "Can Bob read it?",
      rest: "",
    });
  });

  test("a question mark in an address ends nothing", () => {
    expect(
      headline(
        "Does /api/x?cb=1 answer from a cache (e.g. /api/y?cb=2) or not? Check both.",
      ),
    ).toBe("Does /api/x?cb=1 answer from a cache (e.g. /api/y?cb=2) or not?");
  });

  test("without a question it is the first sentence", () => {
    expect(questionParts("Read the limits route. Then stop.")).toEqual({
      headline: "Read the limits route.",
      rest: "Then stop.",
    });
    expect(headline("Read GET /v1.2/limits as an admin")).toBe(
      "Read GET /v1.2/limits as an admin",
    );
  });

  test("a short form or a step's number ends no sentence", () => {
    expect(headline("Try the writes, e.g. PATCH and PUT. Then stop.")).toBe(
      "Try the writes, e.g. PATCH and PUT.",
    );
    expect(headline("Steps: 1. sign in 2. read it. Then stop.")).toBe(
      "Steps: 1. sign in 2. read it.",
    );
  });

  test("a line break ends the first sentence", () => {
    expect(questionParts("Read the route\nAs Alice.")).toEqual({
      headline: "Read the route",
      rest: "As Alice.",
    });
  });
});

describe("the rest", () => {
  test("numbered steps on one line are a list, the words around them paragraphs", () => {
    expect(
      questionBlocks(
        "Work in this order: 1. Sign in as Alice. 2. Read /print. 3. Stop.\nDo not use the shared one.",
      ),
    ).toEqual([
      { kind: "text", text: "Work in this order:" },
      { kind: "steps", steps: ["Sign in as Alice.", "Read /print.", "Stop."] },
      { kind: "text", text: "Do not use the shared one." },
    ]);
  });

  test("a single number, or numbers that do not count up from 1, are text", () => {
    expect(questionBlocks("Send 2. Then 5. Stop.")).toEqual([
      { kind: "text", text: "Send 2. Then 5. Stop." },
    ]);
    expect(questionBlocks("")).toEqual([]);
  });
});

test("a match is marked whatever its case, and the text stays whole", () => {
  expect(matchParts("An Invite link, an invite", "invite")).toEqual([
    { text: "An ", match: false },
    { text: "Invite", match: true },
    { text: " link, an ", match: false },
    { text: "invite", match: true },
  ]);
  expect(matchParts("An invite", "  ")).toEqual([
    { text: "An invite", match: false },
  ]);
});
