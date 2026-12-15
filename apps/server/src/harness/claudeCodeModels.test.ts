/**
 * The Claude Code catalogue's reasoning descriptor: an instance whose models name a 5.5
 * model keeps it, so a pill's thinking reaches the SDK as `effort` instead of being dropped.
 */
import { describe, expect, test } from "bun:test";

import { CLAUDE_CODE_MODELS } from "./claudeCodeClient";

describe("the Claude Code catalogue offers effort on the Claude 5 models", () => {
  test("the 5.5 models carry the effort descriptor with its five levels", () => {
    for (const id of [
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ]) {
      const descriptor = CLAUDE_CODE_MODELS.find((model) => model.id === id)
        ?.optionDescriptors?.[0];
      expect(
        `${id}: ${descriptor?.id ?? "none"} ${(descriptor?.type === "select" ? descriptor.options : []).map((choice) => choice.id).join(",")}`,
      ).toBe(`${id}: effort default,low,medium,high,xhigh,max`);
    }
  });
});
