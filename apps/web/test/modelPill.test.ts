/**
 * The model pill's words (`oc › openai/gpt-5.6-sol › high`): one function set for the
 * importer's composer and every settings row, so they say the same thing the same way.
 */
import { describe, expect, test } from "bun:test";

import type { HarnessInstanceView } from "@bit/contracts";

import {
  harnessShortName,
  pillText,
  resolvePill,
  thinkingSegment,
} from "../src/lib/modelPill";

const THINKING = {
  id: "variant",
  label: "Thinking",
  type: "select" as const,
  options: [
    { id: "default", label: "Default", isDefault: true },
    { id: "high", label: "High" },
    { id: "max", label: "Max" },
  ],
};

const instance = (
  instanceId: string,
  driver: string,
  isDefault: boolean,
  defaultModel: string,
): HarnessInstanceView => ({
  instanceId,
  driver,
  displayName: driver === "opencode" ? "OpenCode" : "Claude Code",
  version: "1",
  ready: true,
  auth: "authenticated",
  isDefault,
  defaultModel,
  models: [
    { id: defaultModel, optionDescriptors: [THINKING] },
    { id: "plain/model" },
  ],
});

const INSTANCES = [
  instance("opencode", "opencode", true, "openai/gpt-5.6-sol"),
  instance("claude-code", "claude-code", false, "claude-opus-5"),
];

describe("the harness's short code", () => {
  test("cc and oc for the two drivers, else the name's first letters", () => {
    expect(harnessShortName("claude-code", "Claude Code")).toBe("cc");
    expect(harnessShortName("opencode", "OpenCode")).toBe("oc");
    expect(harnessShortName(undefined, "OpenCode")).toBe("oc");
    expect(harnessShortName("stub", "Stub Harness")).toBe("st");
  });
});

describe("a settings pill read through this server", () => {
  test("null parts read through the server's defaults, and thinking shows the model's default", () => {
    const resolved = resolvePill(
      { harness: null, model: null, thinking: null },
      INSTANCES,
    );
    expect(pillText(resolved)).toBe("oc › openai/gpt-5.6-sol › default");
  });

  test("a stored level is shown as itself; a model with no thinking option has two parts", () => {
    expect(
      pillText(
        resolvePill(
          { harness: "claude-code", model: null, thinking: "max" },
          INSTANCES,
        ),
      ),
    ).toBe("cc › claude-opus-5 › max");
    expect(
      pillText(
        resolvePill(
          { harness: "opencode", model: "plain/model", thinking: null },
          INSTANCES,
        ),
      ),
    ).toBe("oc › plain/model");
  });

  test("a harness this server does not configure is named by its id", () => {
    const resolved = resolvePill(
      { harness: "gone", model: "x/y", thinking: null },
      INSTANCES,
    );
    expect(resolved.instance).toBeUndefined();
    expect(pillText(resolved)).toBe("go › x/y");
  });
});

describe("a chat composer's thinking segment", () => {
  test("the level picked, else the default, else nothing", () => {
    expect(
      thinkingSegment([THINKING], [{ id: "variant", value: "high" }]),
    ).toBe("high");
    expect(thinkingSegment([THINKING], [])).toBe("default");
    expect(thinkingSegment([], [])).toBeUndefined();
  });
});
