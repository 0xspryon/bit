/**
 * The Pi thinking descriptor's default choice (bug-forge 3, 2026-11-28): labelled "Default",
 * so the pill reads `Pi › model › Default`, while its id — what a selection stores and what
 * `piThinkingOf` and the resume probe key on — stays the shared default choice.
 */
import { describe, expect, test } from "bun:test";
import { MODEL_OPTION_DEFAULT_CHOICE } from "@bit/contracts";

import {
  PI_THINKING_OPTION,
  piThinkingDescriptor,
  piThinkingOf,
} from "./piThinking";

describe("piThinkingDescriptor", () => {
  test("labels Pi's default choice 'Default' and keeps its id", () => {
    const descriptor = piThinkingDescriptor(["low", "high"]);
    expect(descriptor?.id).toBe(PI_THINKING_OPTION);
    expect(descriptor?.options[0]).toEqual({
      id: MODEL_OPTION_DEFAULT_CHOICE,
      label: "Default",
      isDefault: true,
    });
    expect(descriptor?.options.map((option) => option.label)).toEqual([
      "Default",
      "Low",
      "High",
    ]);
  });

  test("the default choice is still never sent as a level", () => {
    expect(
      piThinkingOf([
        { id: PI_THINKING_OPTION, value: MODEL_OPTION_DEFAULT_CHOICE },
      ]),
    ).toBeUndefined();
    expect(piThinkingOf([{ id: PI_THINKING_OPTION, value: "high" }])).toBe(
      "high",
    );
  });
});
