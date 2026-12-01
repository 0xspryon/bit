/**
 * The triager in a goal's settings (findings loop F4): which model a triager runs on when
 * its pill names none, the pill it actually gets, and what a save is held to.
 *
 * The rule is the operator's: the highest Haiku any configured instance lists, else the
 * highest GLM Flash, else the first model of the first instance — at `low` thinking where
 * the model offers that level. Pure functions of the contracts; they are tested here
 * because the contracts package has no suite of its own.
 */
import { describe, expect, test } from "bun:test";

import {
  GoalSettings,
  TRIAGER_DEFINITION_ID,
  builtInGoalSettings,
  builtInTriager,
  defaultTriagerPill,
  goalSettingsProblems,
  triagerPillFor,
  type SettingsCatalogue,
} from "@bit/contracts";
import { Schema } from "effect";

import { BUILT_IN_GOAL_AGENT_DEFINITIONS } from "./registry";

type Instance = SettingsCatalogue["instances"][number];

const LEVELS = [{ options: [{ id: "low" }, { id: "medium" }, { id: "high" }] }];

const instance = (
  instanceId: string,
  models: readonly (string | { id: string; levels: boolean })[],
  over: Partial<Instance> = {},
): Instance => ({
  instanceId,
  isDefault: false,
  defaultModel:
    typeof models[0] === "string" ? models[0] : (models[0]?.id ?? ""),
  models: models.map((model) =>
    typeof model === "string"
      ? { id: model }
      : {
          id: model.id,
          ...(model.levels ? { optionDescriptors: LEVELS } : {}),
        },
  ),
  ...over,
});

describe("the model a triager runs on when its pill names none", () => {
  test("the highest Haiku any configured instance lists, at low thinking where the model offers it", () => {
    expect(
      defaultTriagerPill([
        instance("pi", ["openai/gpt-5.6-sol", "anthropic/claude-haiku-4.5"]),
        instance("cc", [
          "claude-opus-5-5",
          "claude-haiku-4-5",
          { id: "claude-haiku-5-5", levels: true },
          "haiku",
        ]),
      ]),
    ).toEqual({ harness: "cc", model: "claude-haiku-5-5", thinking: "low" });
    // No thinking levels on the model: none is named, rather than one it does not have.
    expect(
      defaultTriagerPill([
        instance("cc", ["claude-haiku-5-5", "claude-opus-5-5"]),
      ]),
    ).toEqual({ harness: "cc", model: "claude-haiku-5-5", thinking: null });
  });

  test("versions compare as numbers, an alias with no number is the lowest, and a tie goes to the instance configured first", () => {
    // 4.10 is higher than 4.9, which a string comparison gets wrong.
    expect(
      defaultTriagerPill([
        instance("a", ["claude-haiku-4-9", "claude-haiku-4-10"]),
      ])?.model,
    ).toBe("claude-haiku-4-10");
    expect(
      defaultTriagerPill([instance("a", ["haiku", "claude-haiku-3"])])?.model,
    ).toBe("claude-haiku-3");
    expect(
      defaultTriagerPill([
        instance("first", ["anthropic/claude-haiku-5.5"]),
        instance("second", ["claude-haiku-5-5"]),
      ]),
    ).toMatchObject({ harness: "first", model: "anthropic/claude-haiku-5.5" });
  });

  test("with no Haiku, the highest GLM Flash — however the instance spells it", () => {
    expect(
      defaultTriagerPill([
        instance("zai", ["glm-5.3", "glm-5.2-flash", "glm-5.3-flash"]),
        instance("oc", ["opencode/glm-5.1-flash-free"]),
      ]),
    ).toMatchObject({ harness: "zai", model: "glm-5.3-flash" });
    expect(
      defaultTriagerPill([
        instance("oc", ["opencode/glm-5.3-flash-free", "x"]),
      ]),
    ).toMatchObject({ harness: "oc", model: "opencode/glm-5.3-flash-free" });
    // A Haiku anywhere beats a Flash anywhere.
    expect(
      defaultTriagerPill([
        instance("zai", ["glm-5.3-flash"]),
        instance("cc", ["claude-haiku-4-5"]),
      ]),
    ).toMatchObject({ harness: "cc", model: "claude-haiku-4-5" });
  });

  test("with neither, the first model of the first instance; an instance that is down or unread is passed over for the first two; none configured is undefined", () => {
    expect(
      defaultTriagerPill([
        instance("pi", [{ id: "openai/gpt-5.6-sol", levels: true }, "other"]),
        instance("b", ["second/first"]),
      ]),
    ).toEqual({ harness: "pi", model: "openai/gpt-5.6-sol", thinking: "low" });
    expect(
      defaultTriagerPill([
        instance("down", ["claude-haiku-5-5"], { ready: false }),
        instance("unread", ["claude-haiku-5-5"], { catalogueKnown: false }),
        instance("up", ["glm-5.3-flash"]),
      ]),
    ).toMatchObject({ harness: "up", model: "glm-5.3-flash" });
    expect(defaultTriagerPill([])).toBeUndefined();
  });
});

describe("the pill a triager actually runs on", () => {
  const instances = [
    instance("cc", [
      { id: "claude-haiku-5-5", levels: true },
      "claude-opus-5-5",
    ]),
  ];

  test("a pill that names nothing takes the default; its own thinking level is kept", () => {
    expect(
      triagerPillFor({ harness: null, model: null, thinking: null }, instances),
    ).toEqual({ harness: "cc", model: "claude-haiku-5-5", thinking: "low" });
    expect(
      triagerPillFor(
        { harness: null, model: null, thinking: "high" },
        instances,
      ),
    ).toEqual({ harness: "cc", model: "claude-haiku-5-5", thinking: "high" });
  });

  test("a pill that names a harness or a model is the operator's choice, untouched", () => {
    const chosen = { harness: "cc", model: "claude-opus-5-5", thinking: null };
    expect(triagerPillFor(chosen, instances)).toEqual(chosen);
    const modelOnly = {
      harness: null,
      model: "claude-opus-5-5",
      thinking: null,
    };
    expect(triagerPillFor(modelOnly, instances)).toEqual(modelOnly);
    // No instance configured: nothing to choose from, and the pill is left as it is.
    const empty = { harness: null, model: null, thinking: null };
    expect(triagerPillFor(empty, [])).toEqual(empty);
  });
});

describe("the triager in a settings record", () => {
  const catalogue: SettingsCatalogue = {
    definitions: BUILT_IN_GOAL_AGENT_DEFINITIONS,
    instances: [instance("cc", ["claude-haiku-5-5"], { isDefault: true })],
  };

  test("the built-in record names bit's triager, and it is among the built-in definitions", () => {
    expect(builtInGoalSettings().triager).toEqual(builtInTriager());
    expect(builtInTriager().definitionId).toBe(TRIAGER_DEFINITION_ID);
    expect(
      BUILT_IN_GOAL_AGENT_DEFINITIONS.find(
        (each) => each.id === TRIAGER_DEFINITION_ID,
      )?.role,
    ).toBe("triager");
    expect(goalSettingsProblems(builtInGoalSettings(), catalogue)).toEqual([]);
  });

  test("a record stored before the triager existed decodes with the built-in one", () => {
    const older = Object.fromEntries(
      Object.entries(
        Schema.encodeSync(GoalSettings)(builtInGoalSettings()) as Record<
          string,
          unknown
        >,
      ).filter(([key]) => key !== "triager"),
    );
    expect("triager" in older).toBe(false);
    expect(Schema.decodeUnknownSync(GoalSettings)(older).triager).toEqual(
      builtInTriager(),
    );
  });

  test("a save is held to a loaded definition of the triager role, and to a pill this server can run", () => {
    const withTriager = (triager: ReturnType<typeof builtInTriager>) => ({
      ...builtInGoalSettings(),
      triager,
    });
    expect(
      goalSettingsProblems(
        withTriager({ ...builtInTriager(), definitionId: "gone" }),
        catalogue,
      ),
    ).toEqual([
      {
        path: "triager.definitionId",
        message:
          "The triager names 'gone', which is not in this target's loaded agent definitions.",
      },
    ]);
    // A worker cannot be put in the triager's seat: it would be judging its own kind's claim
    // with a worker's instructions.
    const asWorker = goalSettingsProblems(
      withTriager({ ...builtInTriager(), definitionId: "worker" }),
      catalogue,
    );
    expect(asWorker.map((each) => each.path)).toEqual(["triager.definitionId"]);
    expect(asWorker[0]?.message).toContain("a worker agent, not a triager");
    const badPill = goalSettingsProblems(
      withTriager({
        ...builtInTriager(),
        pill: { harness: "nowhere", model: "m", thinking: null },
      }),
      catalogue,
    );
    expect(badPill.map((each) => each.path)).toEqual(["triager.pill"]);
  });
});
