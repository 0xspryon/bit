/**
 * What the web calls a model (follow-ups A, 2026-11-11): a configured label, else the
 * provider's own name, else the id — on every surface that words a model. The rule is
 * `@bit/contracts`' `modelDisplayName`; `modelNames.ts` finds the catalogue it applies to;
 * the footer, the switch notice and the meter's source line each take it as a function.
 */
import { describe, expect, test } from "bun:test";

import {
  modelDisplayName,
  modelOptionsSummary,
  turnModelName,
  type ConversationModelSwitched,
  type HarnessInstanceView,
  type ModelOptionDescriptor,
} from "@bit/contracts";

import { turnFooterText, type ThreadTurn } from "../src/lib/chatShell";
import type { ChatGroup } from "../src/lib/chat";
import { switchedNotice } from "../src/lib/conversationChat";
import { crumbLabel, crumbMeter, crumbSource } from "../src/lib/crumbMeter";
import {
  modelDescriptorsIn,
  modelNameIn,
  modelWithOptions,
  provenanceModelIn,
  turnModelNameIn,
} from "../src/lib/modelNames";

/** Pi's descriptor for `zai/glm-5.3-flash`, as the server builds it (`piThinking.ts`). */
const thinking: ModelOptionDescriptor = {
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

const instance = (
  over: Partial<HarnessInstanceView> & Pick<HarnessInstanceView, "instanceId">,
): HarnessInstanceView => ({
  driver: "claude-code",
  displayName: over.instanceId,
  version: "1",
  ready: true,
  auth: "unknown",
  isDefault: false,
  defaultModel: over.models?.[0]?.id ?? "",
  models: [],
  ...over,
});

const HARNESSES: readonly HarnessInstanceView[] = [
  instance({
    instanceId: "claude-code",
    displayName: "Claude Code",
    isDefault: true,
    models: [{ id: "claude-sonnet-5" }, { id: "claude-haiku-4-5" }],
  }),
  instance({
    instanceId: "cc-zai",
    displayName: "Claude Code · z.ai",
    models: [
      { id: "sonnet", label: "GLM-5.3 Flash", reportedAs: "glm-5.3-flash" },
      { id: "opus", reportedAs: "glm-5.3" },
      { id: "haiku" },
    ],
  }),
  instance({
    instanceId: "pi-zai",
    driver: "pi",
    displayName: "Pi · z.ai",
    models: [
      {
        id: "zai/glm-5.3-flash",
        label: "GLM-5.3-Flash",
        optionDescriptors: [thinking],
      },
    ],
  }),
];

describe("modelDisplayName", () => {
  const zai = HARNESSES[1]?.models;

  test("the label, else the provider's name, else the name as given", () => {
    expect(modelDisplayName(zai, "sonnet")).toBe("GLM-5.3 Flash");
    expect(modelDisplayName(zai, "opus")).toBe("glm-5.3");
    expect(modelDisplayName(zai, "haiku")).toBe("haiku");
    expect(modelDisplayName(zai, "unlisted")).toBe("unlisted");
    expect(modelDisplayName(undefined, "claude-sonnet-5")).toBe(
      "claude-sonnet-5",
    );
  });

  test("a frame's spelling finds its entry: the provider's name, or a dated id", () => {
    expect(modelDisplayName(zai, "glm-5.3-flash")).toBe("GLM-5.3 Flash");
    expect(
      modelDisplayName(
        [{ id: "claude-haiku-4-5", label: "Haiku" }],
        "claude-haiku-4-5-20251001",
      ),
    ).toBe("Haiku");
  });

  test("a provider's name two aliases resolve to names neither: it is shown as given, as the server matches it (fuq, R1-n1)", () => {
    const shared = [
      { id: "sonnet", label: "Sonnet here", reportedAs: "glm-5.3-flash" },
      { id: "haiku", label: "Haiku here", reportedAs: "glm-5.3-flash" },
      { id: "opus", label: "Opus here", reportedAs: "glm-5.3" },
    ];
    expect(modelDisplayName(shared, "glm-5.3-flash")).toBe("glm-5.3-flash");
    expect(modelDisplayName(shared, "glm-5.3")).toBe("Opus here");
  });

  test("a live turn's bare id finds the catalogue's provider-named entry, and only when one does (bug-forge D, C2 review 3 N1)", () => {
    const pi = [
      { id: "openai/gpt-5.6-luna", label: "GPT-5.6 Luna" },
      { id: "zai/glm-5.3-flash", label: "GLM-5.3 Flash" },
    ];
    expect(modelDisplayName(pi, "gpt-5.6-luna")).toBe("GPT-5.6 Luna");
    // Two providers' models of one name: neither is guessed.
    expect(
      modelDisplayName(
        [...pi, { id: "azure/gpt-5.6-luna", label: "Azure Luna" }],
        "gpt-5.6-luna",
      ),
    ).toBe("gpt-5.6-luna");
  });
});

describe("modelOptionsSummary", () => {
  test("what was set, by its choice's label; the default and nothing are nothing", () => {
    expect(
      modelOptionsSummary([thinking], [{ id: "thinkingLevel", value: "high" }]),
    ).toBe("High");
    expect(
      modelOptionsSummary(
        [thinking],
        [{ id: "thinkingLevel", value: "default" }],
      ),
    ).toBe("");
    expect(modelOptionsSummary([thinking], undefined)).toBe("");
    // A value the model no longer offers is said as itself (rule 4).
    expect(
      modelOptionsSummary(
        [thinking],
        [{ id: "thinkingLevel", value: "xhigh" }],
      ),
    ).toBe("xhigh");
  });
});

describe("modelNameIn", () => {
  test("in its own instance's catalogue, by id or by display name", () => {
    expect(modelNameIn(HARNESSES, { instanceId: "cc-zai" }, "sonnet")).toBe(
      "GLM-5.3 Flash",
    );
    expect(
      modelNameIn(HARNESSES, { harness: "Claude Code · z.ai" }, "opus"),
    ).toBe("glm-5.3");
    expect(
      modelNameIn(HARNESSES, { instanceId: "claude-code" }, "claude-sonnet-5"),
    ).toBe("claude-sonnet-5");
  });

  test("a row's provider/model finds a catalogue that names models without their provider, so a label shows (goal port D1)", () => {
    const labelled = HARNESSES.map((each) =>
      each.instanceId === "claude-code"
        ? {
            ...each,
            models: [{ id: "claude-haiku-4-5", label: "Claude Haiku 4.5" }],
          }
        : each,
    );
    expect(
      modelNameIn(
        labelled,
        { instanceId: "claude-code" },
        "anthropic/claude-haiku-4-5",
      ),
    ).toBe("Claude Haiku 4.5");
    // Pi's ids carry their provider and still match whole.
    expect(
      modelNameIn(HARNESSES, { instanceId: "pi-zai" }, "zai/glm-5.3-flash"),
    ).toBe("GLM-5.3-Flash");
    // Nothing with no catalogue entry after the provider either.
    expect(
      modelNameIn(labelled, { instanceId: "claude-code" }, "anthropic/mystery"),
    ).toBe("anthropic/mystery");
  });

  test("with no instance known, the first catalogue that names it", () => {
    expect(modelNameIn(HARNESSES, undefined, "sonnet")).toBe("GLM-5.3 Flash");
    expect(modelNameIn(HARNESSES, { instanceId: "gone" }, "sonnet")).toBe(
      "GLM-5.3 Flash",
    );
    expect(modelNameIn(HARNESSES, undefined, "mystery")).toBe("mystery");
  });

  test("a model with what was chosen of it, as the chip and the lists say it", () => {
    expect(
      modelWithOptions(
        HARNESSES,
        { instanceId: "pi-zai" },
        "zai/glm-5.3-flash",
        [{ id: "thinkingLevel", value: "high" }],
      ),
    ).toBe("GLM-5.3-Flash · High");
    expect(
      modelWithOptions(
        HARNESSES,
        { instanceId: "pi-zai" },
        "zai/glm-5.3-flash",
        undefined,
      ),
    ).toBe("GLM-5.3-Flash");
  });

  test("a provenance row: the name where the catalogue has one, else provider/model", () => {
    expect(provenanceModelIn(HARNESSES, "cc-zai", "zai", "sonnet")).toBe(
      "GLM-5.3 Flash",
    );
    expect(
      provenanceModelIn(
        HARNESSES,
        "claude-code",
        "anthropic",
        "claude-sonnet-5",
      ),
    ).toBe("anthropic/claude-sonnet-5");
  });
});

describe("a turn's own model (Follow-ups T, B)", () => {
  const zai = HARNESSES[1]?.models;

  test("is said as the harness spelled it, never as the alias that resolves to it", () => {
    // `sonnet` resolves to glm-5.3-flash and alone to it: a chosen model's name would say
    // its label, but which alias a past turn ran under is not recorded.
    expect(modelDisplayName(zai, "glm-5.3-flash")).toBe("GLM-5.3 Flash");
    expect(turnModelName(zai, "glm-5.3-flash")).toBe("glm-5.3-flash");
    expect(turnModelName(zai, "glm-5.3")).toBe("glm-5.3");
    expect(turnModelName(zai, "unlisted")).toBe("unlisted");
    expect(turnModelName(undefined, "glm-5.3")).toBe("glm-5.3");
  });

  test("is worded by an entry whose id names it: a dated id, a provider prefix, Pi's ids", () => {
    expect(
      turnModelName(
        [{ id: "claude-haiku-4-5", label: "Haiku" }],
        "claude-haiku-4-5-20251001",
      ),
    ).toBe("Haiku");
    expect(
      turnModelName(
        [{ id: "openai/gpt-5.6-luna", label: "GPT-5.6 Luna" }],
        "gpt-5.6-luna",
      ),
    ).toBe("GPT-5.6 Luna");
    // Pi records real ids, so its turns read exactly as before.
    for (const model of ["zai/glm-5.3-flash", "glm-5.3-flash"])
      expect(turnModelNameIn(HARNESSES, { instanceId: "pi-zai" }, model)).toBe(
        modelNameIn(HARNESSES, { instanceId: "pi-zai" }, model),
      );
    expect(
      turnModelNameIn(HARNESSES, { instanceId: "pi-zai" }, "zai/glm-5.3-flash"),
    ).toBe("GLM-5.3-Flash");
  });

  test("with no instance known, the first catalogue whose id names it, else as given", () => {
    expect(turnModelNameIn(HARNESSES, undefined, "zai/glm-5.3-flash")).toBe(
      "GLM-5.3-Flash",
    );
    expect(turnModelNameIn(HARNESSES, undefined, "glm-5.3")).toBe("glm-5.3");
  });
});

describe("the surfaces that word a model take the rule", () => {
  const name = (model: string) =>
    turnModelNameIn(HARNESSES, { instanceId: "cc-zai" }, model);

  test("a turn's footer names each model that answered as the harness spelled it", () => {
    const group = {
      subject: { startedAt: 1_000 },
      rows: [
        { item: { model: "glm-5.3-flash", at: 2_000 } },
        { item: { model: "glm-5.3", at: 3_000 } },
      ],
    } as unknown as ChatGroup<ThreadTurn>;
    const said = turnFooterText(group, { agent: "Importer", name });
    expect(said.startsWith("Importer · glm-5.3-flash → glm-5.3")).toBe(true);
    expect(said).not.toContain("sonnet");
    expect(said).not.toContain("GLM-5.3 Flash");
  });

  test("a footer whose turn names no model says none, not the session's current one", () => {
    const group = {
      subject: { startedAt: null },
      rows: [],
    } as unknown as ChatGroup<ThreadTurn>;
    expect(turnFooterText(group, { agent: "Importer", name })).toBe("Importer");
  });

  test("a switch's notice names both models by their labels", () => {
    const switched: ConversationModelSwitched = {
      conversationId: "imp_1",
      harnessInstanceId: "cc-zai",
      model: "opus",
      modelOptions: [],
      droppedModelOptionIds: [],
      applied: "live",
      changed: true,
    };
    const said = switchedNotice({
      switched,
      previous: "sonnet",
      working: true,
      name,
    });
    expect(said).toContain("Now on glm-5.3.");
    expect(said).toContain("finishes on GLM-5.3 Flash");
    expect(said).not.toContain("sonnet");
    expect(said).not.toContain("opus");
  });

  test("the meter's recount line names the model by its label", () => {
    const meter = crumbMeter(
      {
        reading: {
          conversationId: "imp_1",
          model: "sonnet",
          used: 1_000,
          usedModel: "sonnet",
          window: 200_000,
          reading: "measured",
          breakdown: { _tag: "none", reason: "not_asked" },
          measuredAt: 1,
        },
        previous: null,
        cause: "recount",
      },
      undefined,
    );
    expect(crumbSource(meter, name)).toBe("Recounted for GLM-5.3 Flash");
  });

  test("a switch's notice names an option by its label and its choice's, not their ids (follow-ups A review, L4)", () => {
    const switched: ConversationModelSwitched = {
      conversationId: "imp_1",
      harnessInstanceId: "pi-zai",
      model: "zai/glm-5.3-flash",
      modelOptions: [
        { id: "thinkingLevel", value: "high" },
        { id: "mystery", value: "on" },
      ],
      droppedModelOptionIds: [],
      applied: "recorded",
      changed: true,
    };
    const said = switchedNotice({
      switched,
      previous: "zai/glm-5.3-flash",
      working: false,
      name: (model) => modelNameIn(HARNESSES, { instanceId: "pi-zai" }, model),
      descriptors: (model) =>
        modelDescriptorsIn(HARNESSES, { instanceId: "pi-zai" }, model),
    });
    expect(
      said.startsWith("Now on GLM-5.3-Flash (Thinking: High, mystery: on)."),
    ).toBe(true);
    expect(said).not.toContain("thinkingLevel");
    // The default choice is said by its label too.
    expect(
      switchedNotice({
        switched: {
          ...switched,
          modelOptions: [{ id: "thinkingLevel", value: "default" }],
        },
        previous: "zai/glm-5.3-flash",
        working: false,
        descriptors: (model) =>
          modelDescriptorsIn(HARNESSES, { instanceId: "pi-zai" }, model),
      }),
    ).toContain("(Thinking: Default)");
  });

  test("a session the harness no longer has is said as gone, not as not asked (follow-ups A review, L4)", () => {
    const meter = crumbMeter(
      {
        reading: {
          conversationId: "imp_1",
          model: "zai/glm-5.3-flash",
          used: null,
          usedModel: null,
          window: 200_000,
          reading: "gone",
          breakdown: { _tag: "none", reason: "harness_gives_none" },
          measuredAt: 1,
        },
        previous: null,
        cause: "opened",
      },
      undefined,
    );
    expect(crumbLabel(meter)).toBe("Session context · session gone");
  });
});

/**
 * A model as a session reports it, named as the catalogue spells it (bug-forge C2 fix 1,
 * N4): a goal chat's or a stage's footer said `claude-haiku-4-5-20251001` where every pill
 * says `claude-haiku-4-5`.
 */
describe("a reported spelling of a catalogue model", () => {
  test("the dated id is said as the catalogue's own, with or without its instance", () => {
    expect(
      modelNameIn(
        HARNESSES,
        { instanceId: "claude-code" },
        "claude-haiku-4-5-20251001",
      ),
    ).toBe("claude-haiku-4-5");
    expect(modelNameIn(HARNESSES, undefined, "claude-haiku-4-5-20251001")).toBe(
      "claude-haiku-4-5",
    );
  });

  test("a provider-prefixed one too, and one the catalogue does not list stays as given", () => {
    expect(
      modelDisplayName(HARNESSES[0]?.models, "anthropic/claude-sonnet-5"),
    ).toBe("claude-sonnet-5");
    expect(modelNameIn(HARNESSES, undefined, "gpt-9-unknown")).toBe(
      "gpt-9-unknown",
    );
  });

  test("a turn's footer names the reported model as the catalogue does", () => {
    const group = {
      key: "turn:1",
      subject: {
        message: "go",
        number: 1,
        at: 0,
        working: false,
        queued: false,
        sentNow: false,
        startedAt: 0,
        midBlock: false,
      },
      prose: { _tag: "live" },
      rows: [
        {
          key: "r1",
          item: {
            _tag: "item",
            id: "replay:1",
            origin: "activity",
            sequence: null,
            kind: "turn.reply",
            at: 1_000,
            attemptId: null,
            roundId: null,
            goalId: "goal_1",
            importId: null,
            headline: "Reply",
            body: "done",
            tool: null,
            toolName: null,
            input: null,
            output: null,
            callId: null,
            outcome: null,
            model: "claude-haiku-4-5-20251001",
          },
          proposedBy: null,
          result: null,
          write: null,
          summary: null,
        },
      ],
    } as unknown as ChatGroup<ThreadTurn>;
    expect(
      turnFooterText(group, {
        agent: "Goal agent",
        name: (model) =>
          turnModelNameIn(HARNESSES, { instanceId: "claude-code" }, model),
      }),
    ).toBe("Goal agent · claude-haiku-4-5 · 1s");
  });
});
