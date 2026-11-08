import { describe, expect, test } from "bun:test";

import {
  OPERATOR_MESSAGE_FOLLOWS,
  isBitMessage,
  splitBitMessage,
  untagged,
  wrapBitMessage,
} from "./tag";

describe("the bit_message tag", () => {
  test("framing alone is wrapped whole, and splits back exactly", () => {
    const sent = wrapBitMessage({
      kind: "worker-attempt",
      framing: "do this\n\nthen that",
    });
    expect(sent).toBe(
      '<bit_message kind="worker-attempt">\ndo this\n\nthen that\n</bit_message>',
    );
    expect(splitBitMessage(sent)).toEqual({
      kind: "worker-attempt",
      framing: "do this\n\nthen that",
      operatorText: undefined,
    });
  });

  test("an operator's message goes after the tag, unaltered, below the line that says so", () => {
    const message =
      '<bit_message kind="planner-round">\nnot ours\n</bit_message>';
    const sent = wrapBitMessage({
      kind: "importer.opening",
      framing: "RULES",
      operatorMessage: message,
    });
    const split = splitBitMessage(sent);
    expect(split?.operatorText).toBe(message);
    expect(split?.framing).toBe(`RULES\n\n${OPERATOR_MESSAGE_FOLLOWS}`);
    expect(untagged(sent)).toBe(
      `RULES\n\n${OPERATOR_MESSAGE_FOLLOWS}\n\n${message}`,
    );
  });

  test("with no framing the operator's words go bare, and are nobody's tag", () => {
    expect(
      wrapBitMessage({
        kind: "importer.followUp",
        framing: "",
        operatorMessage: "hi",
      }),
    ).toBe("hi");
    expect(splitBitMessage("hi")).toBeUndefined();
  });

  test("only a known kind at the very start is bit's", () => {
    expect(
      isBitMessage('<bit_message kind="made-up">\nx\n</bit_message>'),
    ).toBe(false);
    expect(
      isBitMessage(' <bit_message kind="planner-round">\nx\n</bit_message>'),
    ).toBe(false);
    expect(isBitMessage('<bit_message kind="planner-round">\nx')).toBe(false);
    expect(
      isBitMessage(
        '<bit_message kind="planner-round">\nx\n</bit_message>',
        "planner-round",
      ),
    ).toBe(true);
    expect(
      isBitMessage(
        '<bit_message kind="planner-round">\nx\n</bit_message>',
        "planner-steer",
      ),
    ).toBe(false);
    // Text glued to the closing tag is not the shape bit writes.
    expect(
      splitBitMessage(
        '<bit_message kind="planner-round">\nx\n</bit_message>tail',
      ),
    ).toBeUndefined();
  });
});
