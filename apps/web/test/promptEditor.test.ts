/**
 * The prompt editor's arithmetic (A10 T3): a locked block moves one line at a time, a
 * variable goes in at the cursor, and gaps with no text beside them are found.
 */
import { describe, expect, test } from "bun:test";

import type { PromptTemplate } from "@bit/contracts";

import {
  agoLabel,
  canMove,
  differs,
  insertText,
  moveBlock,
  plainText,
  promptStateLabel,
  textGaps,
} from "../src/lib/promptEditor";

const T = (value: string) => ({ kind: "text" as const, text: value });
const B = (block: "scope" | "data_rule") => ({ kind: "block" as const, block });

describe("moving a locked block", () => {
  const template: PromptTemplate = [T("a\nb"), B("scope"), T("c")];

  test("up takes the last line of the text above below it", () => {
    expect(moveBlock(template, 1, "up")).toEqual([
      T("a"),
      B("scope"),
      T("b\nc"),
    ]);
  });

  test("down takes the first line of the text below above it", () => {
    expect(moveBlock(template, 1, "down")).toEqual([T("a\nb\nc"), B("scope")]);
  });

  test("a one-line text part is used up, and two blocks swap", () => {
    expect(moveBlock([T("a"), B("scope"), T("c")], 1, "up")).toEqual([
      B("scope"),
      T("a\nc"),
    ]);
    expect(moveBlock([B("scope"), B("data_rule")], 0, "down")).toEqual([
      B("data_rule"),
      B("scope"),
    ]);
  });

  test("an edge block stays, and only a block moves", () => {
    expect(canMove(template, 1, "up")).toBe(true);
    expect(canMove([B("scope"), T("x")], 0, "up")).toBe(false);
    expect(canMove(template, 0, "down")).toBe(false);
    expect(moveBlock(template, 0, "up")).toBe(template);
  });
});

describe("inserting at the cursor", () => {
  test("into the named part, the cursor after the insertion", () => {
    const result = insertText([T("ab"), B("scope")], "X", {
      index: 0,
      start: 1,
      end: 2,
    });
    expect(result.template).toEqual([T("aX"), B("scope")]);
    expect(result.cursor).toBe(2);
  });

  test("with no cursor, at the end of the last text part, or a new part", () => {
    expect(
      insertText([T("a"), B("scope"), T("b")], "X", undefined).template,
    ).toEqual([T("a"), B("scope"), T("bX")]);
    expect(insertText([B("scope")], "X", undefined).template).toEqual([
      B("scope"),
      T("X"),
    ]);
  });
});

describe("the rest", () => {
  test("gaps are slots with no text on either side", () => {
    expect(textGaps([B("scope"), B("data_rule"), T("q")])).toEqual([0, 1]);
    expect(textGaps([T("a")])).toEqual([]);
    expect(textGaps([])).toEqual([]);
  });

  test("plain text names a block on its own line; states and times read as words", () => {
    expect(
      plainText([T("a"), B("scope")], {
        blocks: [{ id: "scope", label: "Scope", why: "" }],
      }),
    ).toBe("a\n[Scope]");
    expect(promptStateLabel("changed")).toBe(
      "bit's text changed since your edit",
    );
    expect(agoLabel(1_000_000 - 120_000, 1_000_000)).toBe("2 min ago");
    expect(differs([T("a"), T("b")], [T("a\nb")])).toBe(false);
  });
});
