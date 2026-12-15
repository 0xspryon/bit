/**
 * Which Claude Code models take an effort level (fun, R1-L6): what the instance's CLI says in
 * `supportedModels()`, read once at its start, decides it — a written list only when the CLI
 * cannot be asked, and then the instance says so on the picker. A pill's thinking reaches
 * the SDK as `effort` for every model the CLI takes one on, an alias and a dated id included.
 */
import { describe, expect, test } from "bun:test";

import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import type { ModelOptionDescriptor } from "@bit/contracts";
import { Effect } from "effect";

import { AgentHarness } from "./agentHarness";
import {
  CLAUDE_CODE_MODELS,
  claudeCodeEffortDescriptor,
  claudeCodeHarness,
  type ClaudeCodeHarnessOptions,
  type ClaudeCodeSdk,
} from "./claudeCodeClient";
import { thinkingOptions } from "./modelOptions";

/** What the CLI said of one model: its levels, "none", or "not named". */
const said = (id: string, rows: readonly ModelInfo[]): string => {
  const answer = claudeCodeEffortDescriptor(id, rows);
  return answer === undefined ? "not named" : levelsOf(answer.descriptor);
};

const levelsOf = (descriptor: ModelOptionDescriptor | undefined): string =>
  descriptor === undefined
    ? "none"
    : `${descriptor.id} ${(descriptor.type === "select" ? descriptor.options : []).map((choice) => choice.id).join(",")}`;

/** What a CLI of 2.1.346 answered on this machine (bit_evidence/fun/effort). */
const ROWS: readonly ModelInfo[] = [
  {
    value: "default",
    resolvedModel: "claude-opus-5-5",
    displayName: "Default",
    description: "",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    value: "opus",
    resolvedModel: "claude-opus-5-5",
    displayName: "Opus",
    description: "",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    value: "claude-haiku-4-5-20251001",
    resolvedModel: "claude-haiku-4-5-20251001",
    displayName: "Haiku 4.5",
    description: "",
  },
  {
    value: "claude-sonnet-4-6",
    resolvedModel: "claude-sonnet-4-6",
    displayName: "Sonnet 4.6",
    description: "",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "max"],
  },
];

describe("the effort a model takes is the CLI's answer (fun, R1-L6)", () => {
  test("by the row's value, the id an alias resolves to, or a dated spelling; none for a model the CLI says takes none; nothing said of one it does not name", () => {
    expect(said("opus", ROWS)).toBe("effort default,low,medium,high,xhigh,max");
    expect(said("claude-opus-5-5", ROWS)).toBe(
      "effort default,low,medium,high,xhigh,max",
    );
    expect(said("claude-sonnet-4-6", ROWS)).toBe(
      "effort default,low,medium,high,max",
    );
    expect(said("claude-haiku-4-5", ROWS)).toBe("none");
    expect(said("claude-opus-9", ROWS)).toBe("not named");
  });

  test("without the CLI's answer, bit's written list still gives the 5.5 models their five levels", () => {
    for (const id of [
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ]) {
      const descriptor = CLAUDE_CODE_MODELS.find((model) => model.id === id)
        ?.optionDescriptors?.[0];
      expect(`${id}: ${levelsOf(descriptor)}`).toBe(
        `${id}: effort default,low,medium,high,xhigh,max`,
      );
    }
  });
});

/** An SDK that only answers the model list: no session is started by these tests. */
const listingSdk = (
  answer: () => Promise<readonly ModelInfo[]>,
): ClaudeCodeSdk & { readonly asked: unknown[] } => {
  const asked: unknown[] = [];
  return {
    asked,
    query: () => {
      throw new Error("no session in this test");
    },
    sessionMessages: () => Promise.resolve([]),
    sessionInfo: () => Promise.resolve(undefined),
    subagentMessages: () => Promise.resolve([]),
    listSubagents: () => Promise.resolve([]),
    supportedModels: (env) => {
      asked.push(env?.["CLAUDE_CONFIG_DIR"]);
      return answer();
    },
  };
};

const instanceOf = (options: ClaudeCodeHarnessOptions) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.map(AgentHarness, (harness) => ({
        instance: harness.instance,
        thinking: (model: string, level: string) =>
          thinkingOptions(harness, model, level),
      })).pipe(
        Effect.provide(
          claudeCodeHarness({ controlTimeout: "2 seconds", ...options }),
        ),
      ),
    ),
  );

describe("an instance's catalogue carries the CLI's effort levels (fun, R1-L6)", () => {
  test("an aliasing instance's models and the stock ids take what the CLI says, asked once with the instance's folder; a pill's level reaches the session or is refused visibly", async () => {
    const sdk = listingSdk(() => Promise.resolve(ROWS));
    const built = await instanceOf({
      sdk,
      configDir: "/cc/zai",
      models: [
        { id: "opus" },
        { id: "claude-haiku-4-5" },
        { id: "claude-sonnet-4-6" },
        // Not in the CLI's answer, as on a config folder no session has run in yet: the
        // written list's answer stands, and a model in neither takes none.
        { id: "claude-sonnet-5" },
        { id: "claude-opus-9" },
      ],
      defaultModel: "opus",
    });
    expect(sdk.asked).toEqual(["/cc/zai"]);
    expect(
      built.instance.models.map(
        (model) => `${model.id}: ${levelsOf(model.optionDescriptors?.[0])}`,
      ),
    ).toEqual([
      "opus: effort default,low,medium,high,xhigh,max",
      "claude-haiku-4-5: none",
      "claude-sonnet-4-6: effort default,low,medium,high,max",
      "claude-sonnet-5: effort default,low,medium,high,xhigh,max",
      "claude-opus-9: none",
    ]);
    expect(built.instance.notice).toBeUndefined();
    expect(built.thinking("opus", "xhigh")).toEqual({
      options: [{ id: "effort", value: "xhigh" }],
      dropped: [],
    });
    // A level the model does not offer falls back to its default, which is not sent; the
    // settings refuse it where it is set.
    expect(built.thinking("claude-sonnet-4-6", "xhigh").options).toEqual([
      { id: "effort", value: "default" },
    ]);
    expect(built.thinking("claude-haiku-4-5", "low").dropped).toEqual([
      "thinking:low",
    ]);
  });

  test("a CLI that cannot be asked leaves bit's written list, and the instance says so", async () => {
    const built = await instanceOf({
      sdk: listingSdk(() => Promise.reject(new Error("no CLI"))),
    });
    expect(
      built.instance.models.find((model) => model.id === "claude-opus-5-5")
        ?.optionDescriptors?.[0]?.id,
    ).toBe("effort");
    expect(built.instance.notice ?? "").toContain(
      "did not say which of its models take a thinking level",
    );
  });
});
