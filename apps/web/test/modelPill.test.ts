/**
 * The model pill's words (`Claude Code · z.ai › GLM-5.3 Flash › High`): one function set for
 * the importer's composer and every settings row, so they say the same thing the same way.
 *
 * Over the instances the goal port runs on (H1–H3): the stock Claude Code instance, a z.ai
 * Claude Code instance whose models are aliases with labels, and Pi with its own levels.
 */
import { describe, expect, test } from "bun:test";

import type {
  HarnessInstanceView,
  ModelOptionDescriptor,
} from "@bit/contracts";

import {
  defaultInstance,
  isFullAccess,
  pillText,
  resolvePill,
  thinkingSegment,
} from "../src/lib/modelPill";

const EFFORT: ModelOptionDescriptor = {
  id: "effort",
  label: "Thinking",
  type: "select",
  options: [
    { id: "default", label: "Default", isDefault: true },
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
    { id: "max", label: "Max" },
  ],
};

/** As `piThinking.ts` builds it for zai/glm-5.3-flash (low/high/max). */
const PI_LEVELS: ModelOptionDescriptor = {
  id: "thinkingLevel",
  label: "Thinking",
  type: "select",
  options: [
    { id: "default", label: "Default", isDefault: true },
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
    { id: "max", label: "Maximum" },
  ],
};

const base = {
  version: "1",
  ready: true,
  auth: "unknown",
  isDefault: false,
} as const;

const STOCK: HarnessInstanceView = {
  ...base,
  instanceId: "claude-code",
  driver: "claude-code",
  displayName: "Claude Code",
  defaultModel: "claude-haiku-4-5",
  models: [
    { id: "claude-haiku-4-5", optionDescriptors: [EFFORT] },
    { id: "claude-sonnet-5", optionDescriptors: [EFFORT] },
  ],
};

const ZAI: HarnessInstanceView = {
  ...base,
  instanceId: "cc-zai",
  driver: "claude-code",
  displayName: "Claude Code · z.ai",
  defaultModel: "sonnet",
  models: [
    {
      id: "opus",
      label: "GLM-5.3",
      reportedAs: "glm-5.3",
      optionDescriptors: [EFFORT],
    },
    // No label: named by the provider's own name, never by the alias.
    { id: "sonnet", reportedAs: "glm-5.3-flash", optionDescriptors: [EFFORT] },
  ],
};

const PI: HarnessInstanceView = {
  ...base,
  instanceId: "pi-zai",
  driver: "pi",
  displayName: "Pi · z.ai",
  defaultModel: "zai/glm-5.3-flash",
  models: [
    {
      id: "zai/glm-5.3-flash",
      label: "GLM-5.3 Flash",
      optionDescriptors: [PI_LEVELS],
    },
    // Declared, and not listed by Pi: no descriptor, so no levels.
    { id: "zai/glm-unlisted", label: "Unlisted" },
  ],
};

/** The resolver's default (first ready) is cc-zai here; the first configured is the stock one. */
const INSTANCES = [{ ...STOCK, ready: false }, { ...ZAI, isDefault: true }, PI];

describe("a settings pill read through this server's instances", () => {
  test("two Claude Code instances read as two harnesses, by their names", () => {
    const stock = resolvePill(
      { harness: "claude-code", model: null, thinking: "high" },
      INSTANCES,
      "challenger",
    );
    const zai = resolvePill(
      { harness: "cc-zai", model: "opus", thinking: "high" },
      INSTANCES,
      "challenger",
    );
    expect(pillText(stock)).toBe("Claude Code › claude-haiku-4-5 › High");
    expect(pillText(zai)).toBe("Claude Code · z.ai › GLM-5.3 › High");
  });

  test("a model is its label, else the provider's name: never the alias", () => {
    const resolved = resolvePill(
      { harness: "cc-zai", model: "sonnet", thinking: null },
      INSTANCES,
      "challenger",
    );
    expect(resolved.model).toBe("sonnet");
    expect(resolved.modelName).toBe("glm-5.3-flash");
    expect(pillText(resolved)).toBe(
      "Claude Code · z.ai › glm-5.3-flash › Default",
    );
  });

  test("Pi's levels by their labels, its default labelled Default; the full-access mark on a worker's pill, not a challenger's (Follow-ups H)", () => {
    expect(
      pillText(
        resolvePill(
          { harness: "pi-zai", model: null, thinking: "max" },
          INSTANCES,
          "challenger",
        ),
      ),
    ).toBe("Pi · z.ai › GLM-5.3 Flash › Maximum");
    expect(
      pillText(
        resolvePill(
          { harness: "pi-zai", model: null, thinking: "max" },
          INSTANCES,
          "worker",
        ),
      ),
    ).toBe("Pi · z.ai › GLM-5.3 Flash › Maximum (full access)");
    const atDefault = resolvePill(
      { harness: "pi-zai", model: "zai/glm-5.3-flash", thinking: null },
      INSTANCES,
      "challenger",
    );
    expect(atDefault.thinkingLabel).toBe("Default");
    expect(atDefault.fullAccess).toBe(false);
    // A model Pi does not list offers no level: two segments.
    expect(
      pillText(
        resolvePill(
          { harness: "pi-zai", model: "zai/glm-unlisted", thinking: null },
          INSTANCES,
          "challenger",
        ),
      ),
    ).toBe("Pi · z.ai › Unlisted");
    // A level the model does not offer says so (fun, R1-L6): its runs go without one.
    expect(
      pillText(
        resolvePill(
          { harness: "pi-zai", model: "zai/glm-unlisted", thinking: "high" },
          INSTANCES,
          "challenger",
        ),
      ),
    ).toBe("Pi · z.ai › Unlisted › high (not offered by this model)");
  });

  test("the server's default is the first configured instance, even when it is not ready (D4)", () => {
    expect(defaultInstance(INSTANCES)?.instanceId).toBe("claude-code");
    const resolved = resolvePill(
      { harness: null, model: null, thinking: null },
      INSTANCES,
      "challenger",
    );
    expect(resolved.instance?.instanceId).toBe("claude-code");
    expect(pillText(resolved)).toBe("Claude Code › claude-haiku-4-5 › Default");
  });

  test("a harness this server does not configure is named by its id and marked not configured, with what it stored", () => {
    const resolved = resolvePill(
      { harness: "gone", model: "x/y", thinking: "high" },
      INSTANCES,
      "challenger",
    );
    expect(resolved.instance).toBeUndefined();
    expect(resolved.fullAccess).toBe(false);
    expect(pillText(resolved)).toBe("gone (not configured) › x/y › high");
  });
});

describe("a chat composer's thinking segment", () => {
  test("the level picked, else the default, by its label; nothing when none is offered", () => {
    expect(thinkingSegment([EFFORT], [{ id: "effort", value: "high" }])).toBe(
      "High",
    );
    expect(thinkingSegment([PI_LEVELS], [])).toBe("Default");
    expect(thinkingSegment([], [])).toBeUndefined();
  });
});

describe("full access (D5, slice 6b: one mark from one map)", () => {
  test("on Pi the importer, the goal agent, the main agent and the workers are marked, not a checking role (Follow-ups H); on Claude Code the workers, the goal agent and the main agent, not a challenger or the importer; nothing on no instance", () => {
    for (const role of ["importer", "goal", "main", "worker"] as const)
      expect(isFullAccess(PI, role)).toBe(true);
    for (const role of [
      "challenger",
      "triager",
      "butler",
      "report_reviewer",
    ] as const)
      expect(isFullAccess(PI, role)).toBe(false);
    expect(isFullAccess(ZAI, "worker")).toBe(true);
    expect(isFullAccess(ZAI, "goal")).toBe(true);
    expect(isFullAccess(ZAI, "main")).toBe(true);
    expect(isFullAccess(ZAI, "challenger")).toBe(false);
    expect(isFullAccess(ZAI, "importer")).toBe(false);
    // A driver this build no longer has reads as Claude Code's row (goal port C1).
    expect(isFullAccess({ driver: "opencode" }, "challenger")).toBe(false);
    expect(isFullAccess(undefined, "worker")).toBe(false);
  });

  test("a Claude Code worker's pill says full access; a challenger's on the same instance does not", () => {
    const pill = { harness: "cc-zai", model: "opus", thinking: "high" };
    expect(pillText(resolvePill(pill, INSTANCES, "worker"))).toBe(
      "Claude Code · z.ai › GLM-5.3 › High (full access)",
    );
    expect(pillText(resolvePill(pill, INSTANCES, "challenger"))).toBe(
      "Claude Code · z.ai › GLM-5.3 › High",
    );
  });
});
