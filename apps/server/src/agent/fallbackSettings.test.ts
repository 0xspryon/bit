/**
 * The fallback main agent in a goal's settings (round fallback1): which family a model is
 * of, and what a save is held to. Pure functions of the contracts, tested here because the
 * contracts package has no suite of its own.
 */
import { describe, expect, test } from "bun:test";

import {
  GoalSettings,
  builtInGoalSettings,
  fallbackFamilyProblem,
  changedSections,
  evaluatorPillFor,
  goalSettingsCheck,
  MODEL_OPTION_DEFAULT_CHOICE,
  modelFamilyOf,
  TURN_YOLO_OFF_FIRST,
  normalizedGoalSettings,
  realModelOf,
  triagerPillFor,
  type ModelPill,
  type SettingsCatalogue,
} from "@bit/contracts";
import { Schema } from "effect";

import { BUILT_IN_GOAL_AGENT_DEFINITIONS } from "./registry";

const CLAUDE = [
  { id: "default", runs: "claude-opus-5-6" },
  { id: "opus", reportedAs: "claude-opus-5-6", runs: "claude-opus-5-6" },
  { id: "claude-fable-5-2", runs: "claude-fable-5-2" },
  // The instance's own catalogue names it; the CLI said nothing.
  { id: "haiku", reportedAs: "claude-haiku-5-5" },
  { id: "sonnet" },
];
/** A Claude Code instance on z.ai: Claude's aliases, GLM's models. */
const ZAI = [
  { id: "opus", reportedAs: "glm-5.3", runs: "glm-5.3" },
  // What a frame once said, against what the CLI says it runs now.
  { id: "haiku", reportedAs: "claude-haiku-5-5", runs: "glm-5.3-flash" },
];

describe("the real model behind a choice", () => {
  const cases: [string, { id: string }[], string, string | undefined][] = [
    ["an alias", CLAUDE, "opus", "claude-opus-5-6"],
    ["the CLI's own pick", CLAUDE, "default", "claude-opus-5-6"],
    [
      "a full name the list gives",
      CLAUDE,
      "claude-fable-5-2",
      "claude-fable-5-2",
    ],
    [
      "a full name an alias stands for",
      CLAUDE,
      "claude-opus-5-6",
      "claude-opus-5-6",
    ],
    [
      "an alias only a frame or the operator named",
      CLAUDE,
      "haiku",
      "claude-haiku-5-5",
    ],
    ["an alias of another provider", ZAI, "opus", "glm-5.3"],
    ["what runs now, over an older name", ZAI, "haiku", "glm-5.3-flash"],
    ["an alias nothing is said of", CLAUDE, "sonnet", undefined],
    [
      "a dated id of a name the list gives",
      CLAUDE,
      "claude-opus-5-6-20261101",
      "claude-opus-5-6",
    ],
    [
      "a full name the list does not give",
      CLAUDE,
      "claude-opus-4-1",
      undefined,
    ],
    ["an id no list gives", [], "opus", undefined],
    [
      "Pi's id, after its provider",
      [{ id: "zai/glm-5.3-flash" }],
      "zai/glm-5.3-flash",
      "glm-5.3-flash",
    ],
    [
      "Pi's id with two prefixes",
      [],
      "openrouter/anthropic/claude-opus-5.6",
      "claude-opus-5.6",
    ],
    ["a provider with no model", [], "zai/", undefined],
  ];
  for (const [what, models, model, real] of cases)
    test(what, () => {
      expect(realModelOf(models, model)).toBe(real);
    });
});

describe("the family of a real model's name", () => {
  const cases: [string, string | undefined][] = [
    ["claude-opus-5-6", "claude"],
    ["claude-opus-4-5-20251101", "claude"],
    ["claude-opus-5-6[1m]", "claude"],
    ["anthropic/claude-haiku-5.5", "claude"],
    ["us.anthropic.claude-opus-5-6-v1:0", "claude"],
    ["gpt-5.6-sol", "gpt"],
    ["GPT-6-Luna", "gpt"],
    ["glm-5.3-flash", "glm"],
    ["glm5", "glm"],
    // OpenAI's other first words: one maker, one filter.
    ["openai/o4-mini", "gpt"],
    ["chatgpt-4o-latest", "gpt"],
    ["codex-mini-latest", "gpt"],
    ["olmo-3", "olmo"],
    ["5.3", undefined],
    ["", undefined],
  ];
  for (const [name, family] of cases)
    test(`${name === "" ? "nothing" : name} is ${family ?? "unknown"}`, () => {
      expect(modelFamilyOf(name)).toBe(family);
    });

  test("two unknown families are not two families", () => {
    expect(
      fallbackFamilyProblem(
        { model: "a", real: undefined },
        { model: "b", real: undefined },
      )?.reason,
    ).toBe("unknown_model");
  });
});

const catalogue: SettingsCatalogue = {
  definitions: BUILT_IN_GOAL_AGENT_DEFINITIONS,
  instances: [
    {
      instanceId: "claude-code",
      isDefault: true,
      defaultModel: "default",
      models: CLAUDE,
    },
    { instanceId: "zai", isDefault: false, defaultModel: "opus", models: ZAI },
    {
      instanceId: "pi",
      isDefault: false,
      defaultModel: "zai/glm-5.3-flash",
      models: [
        { id: "zai/glm-5.3-flash" },
        { id: "anthropic/claude-haiku-5.5" },
      ],
    },
  ],
};
const pill = (
  harness: string | null,
  model: string | null = null,
): ModelPill => ({ harness, model, thinking: null });
const settings = (main: ModelPill, fallbackMain: ModelPill | null) => {
  const built = builtInGoalSettings();
  return {
    ...built,
    plannerChain: built.plannerChain.map((entry, at, all) =>
      at === all.length - 1 ? { ...entry, pill: main } : entry,
    ),
    fallbackMain,
  };
};
const NONE = pill(null);
/** The fallback's own findings: `refused`, `warned` or nothing. */
const said = (
  main: ModelPill,
  fallback: ModelPill | null,
  previous?: ReturnType<typeof settings>,
) => {
  const { problems, warnings } = goalSettingsCheck(
    settings(main, fallback),
    catalogue,
    previous === undefined ? {} : { previous },
  );
  const of = (found: typeof problems) =>
    found.filter((each) => each.path.startsWith("fallbackMain"));
  return of(problems).length > 0
    ? `refused: ${of(problems)[0]?.message ?? ""}`
    : of(warnings).length > 0
      ? `warned: ${of(warnings)[0]?.message ?? ""}`
      : "saved";
};

describe("saving a fallback main agent", () => {
  test("none is the default, and what a record stored before it reads", () => {
    expect(builtInGoalSettings().fallbackMain).toBeNull();
    const old: Record<string, unknown> = {
      ...Schema.encodeSync(GoalSettings)(builtInGoalSettings()),
    };
    delete old["fallbackMain"];
    expect(Schema.decodeUnknownSync(GoalSettings)(old).fallbackMain).toBeNull();
    expect(said(NONE, null)).toBe("saved");
  });

  test("another family is saved, on either harness and through an alias", () => {
    expect(said(NONE, pill("pi"))).toBe("saved");
    expect(said(NONE, pill("zai", "opus"))).toBe("saved");
    expect(said(pill("pi", "zai/glm-5.3-flash"), NONE)).toBe("saved");
    expect(
      said(pill("claude-code", "opus"), pill("pi", "zai/glm-5.3-flash")),
    ).toBe("saved");
  });

  test("the main agent's family is refused, whatever the choice is called", () => {
    expect(said(NONE, pill("pi", "anthropic/claude-haiku-5.5"))).toBe(
      "refused: The fallback main agent runs claude-haiku-5.5 and the main agent runs claude-opus-5-6, both of the claude family. A safety filter that stops one would stop the other too: pick a fallback of another family.",
    );
    expect(said(pill("zai", "opus"), pill("pi"))).toStartWith("refused: ");
    expect(said(pill("claude-code", "opus"), NONE)).toStartWith("refused: ");
  });

  test("a model that cannot be told is refused, on either side", () => {
    expect(said(pill("claude-code", "sonnet"), pill("pi"))).toStartWith(
      "refused: The real model behind the main agent's 'sonnet' cannot be told",
    );
    expect(said(pill("pi"), pill("claude-code", "sonnet"))).toStartWith(
      "refused: The real model behind the fallback main agent's 'sonnet' cannot be told",
    );
  });

  test("while a harness is down or has not said its models, the choice is kept with a warning; two that are known to be one family are still refused", () => {
    const { instances } = catalogue;
    const save = (
      state: { readonly ready?: boolean; readonly catalogueKnown?: boolean },
      fallback: ModelPill,
    ) => {
      const { problems, warnings } = goalSettingsCheck(
        settings(pill("claude-code", "opus"), fallback),
        {
          ...catalogue,
          instances: instances.map((each) =>
            each.instanceId === "claude-code"
              ? { ...each, ...state, models: [] }
              : each,
          ),
        },
      );
      return {
        problems: problems.map((each) => each.path),
        warned: warnings
          .filter((each) => each.path === "fallbackMain")
          .map((each) => each.message),
      };
    };
    for (const state of [{ ready: false }, { catalogueKnown: false }]) {
      const { problems, warned } = save(state, pill("pi"));
      expect(problems).toEqual([]);
      expect(warned).toEqual([
        "claude-code does not say now which model it runs, so bit cannot check that the fallback main agent is of another family than the main agent. The choice is kept, and checked when a round opens.",
      ]);
    }
    // Ready, and it lists nothing of the kind: nothing will be known later either.
    expect(save({}, pill("pi")).problems).toContain("fallbackMain");
    // Down, but its models are known from before: one family is one family.
    const known = goalSettingsCheck(
      settings(NONE, pill("pi", "anthropic/claude-haiku-5.5")),
      {
        ...catalogue,
        instances: instances.map((each) =>
          each.instanceId === "claude-code" ? { ...each, ready: false } : each,
        ),
      },
    );
    expect(known.problems.map((each) => each.path)).toEqual(["fallbackMain"]);
  });

  test("in YOLO mode a save keeps a fallback of another family: taking it away, or moving either agent into the other's family, is refused with what to do first", () => {
    const before = settings(NONE, pill("pi"));
    const problems = (next: ReturnType<typeof settings>, inYolo: boolean) =>
      goalSettingsCheck(next, catalogue, { previous: before, inYolo })
        .problems.filter((each) => each.path === "fallbackMain")
        .map((each) => each.message);
    expect(problems(settings(NONE, null), false)).toEqual([]);
    expect(problems(settings(NONE, null), true)).toEqual([
      expect.stringContaining(TURN_YOLO_OFF_FIRST),
    ]);
    for (const next of [
      settings(pill("zai", "opus"), pill("pi")),
      settings(NONE, pill("pi", "anthropic/claude-haiku-5.5")),
    ])
      expect(problems(next, true).join(" ")).toContain(TURN_YOLO_OFF_FIRST);
    // What leaves a working pair in place is an ordinary save.
    expect(problems(before, true)).toEqual([]);
    expect(problems(settings(NONE, pill("zai", "opus")), true)).toEqual([]);
  });

  test("a later change of the main agent is checked the same way", () => {
    const before = settings(NONE, pill("pi"));
    expect(said(pill("zai", "opus"), pill("pi"), before)).toStartWith(
      "refused: ",
    );
  });

  test("a record the harness made wrong is warned of, not refused, until either choice changes", () => {
    const before = settings(pill("zai", "opus"), pill("pi"));
    expect(said(pill("zai", "opus"), pill("pi"), before)).toMatch(
      /^warned: .* It is kept as saved, and skipped in every round until this changes\.$/u,
    );
    expect(
      said(pill("zai", "opus"), pill("pi", "zai/glm-5.3-flash"), before),
    ).toStartWith("refused: ");
  });

  test("an unknown harness is named once, and no family is claimed for it", () => {
    const { problems } = goalSettingsCheck(
      settings(NONE, pill("gone", "x")),
      catalogue,
    );
    expect(problems.map((each) => each.path)).toEqual(["fallbackMain"]);
  });

  test("it is normalised like every pill, and shown as the chain's section", () => {
    const record = settings(NONE, {
      ...pill("pi"),
      thinking: MODEL_OPTION_DEFAULT_CHOICE,
    });
    expect(normalizedGoalSettings(record).fallbackMain).toEqual(pill("pi"));
    expect(
      changedSections(settings(NONE, null), settings(NONE, pill("pi"))),
    ).toEqual(["planner_chain"]);
  });
});

describe("the model the evaluator runs on", () => {
  const on = (own: ModelPill, main: string | undefined) => {
    const { harness, model } = evaluatorPillFor(
      own,
      catalogue.instances,
      main === undefined ? undefined : modelFamilyOf(main),
    );
    return `${harness ?? ""} ${model ?? ""}`;
  };

  test("its own choice, whatever family it is of", () => {
    expect(on(pill("claude-code", "opus"), "claude-opus-5-5")).toBe(
      "claude-code opus",
    );
  });

  test("left on its default, a model of another family than the main agent's; the triager's default when that cannot be told", () => {
    const family = (choice: string) => {
      const at = choice.indexOf(" ");
      const instance = catalogue.instances.find(
        (each) => each.instanceId === choice.slice(0, at),
      );
      return modelFamilyOf(
        realModelOf(instance?.models ?? [], choice.slice(at + 1)) ?? "",
      );
    };
    expect(family(on(NONE, "claude-opus-5-5"))).toBe("glm");
    expect(family(on(NONE, "glm-5.3"))).toBe("claude");
    const { harness, model } = triagerPillFor(NONE, catalogue.instances);
    expect(on(NONE, undefined)).toBe(`${harness ?? ""} ${model ?? ""}`);
  });
});
