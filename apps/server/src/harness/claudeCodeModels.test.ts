/**
 * Which Claude Code models an instance offers and which take an effort level (fun, R1-L6;
 * fix 1, L4; fup, item 1): **the instance's CLI's answer in `supportedModels()`, asked when
 * bit needs it and shown as the CLI gives it** — bit keeps no list of its own. Asks that
 * arrive together share one probe, an answer is reused for a few seconds and no longer, and
 * when the CLI cannot be asked the instance says so and offers nothing of its own: a stored
 * choice then runs as stored. A pill's thinking reaches the SDK as `effort` for every model
 * the CLI takes one on, an alias and a dated id included.
 */
import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessModelView, ModelOptionDescriptor } from "@bit/contracts";
import { type Duration, Effect, Layer, Logger } from "effect";

import { reportingProbe } from "../errors/fixtures/reportingProbe";
import { AgentHarness } from "./agentHarness";
import {
  claudeCodeEffortDescriptor,
  claudeCodeHarness,
  claudeCodeModelListerOf,
  claudeCodeOfferedModels,
  liveClaudeCodeModelLister,
  liveClaudeCodeSdk,
  type ClaudeCodeHarnessOptions,
  type ClaudeCodeModelListRequest,
  type ClaudeCodeModelLister,
  type ClaudeCodeSdk,
} from "./claudeCodeClient";
import { CLAUDE_CODE_DRIVER } from "./identity";
import {
  askHarnessModels,
  HarnessResolver,
  harnessResolverLayer,
} from "./resolver";
import { STUB_INSTANCE } from "./stubHarness";
import {
  modelOptionsFor,
  resolveSessionModelOptions,
  resolveThinkingOptions,
  thinkingOptions,
} from "./modelOptions";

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
});

/** An SDK no session is started on: these tests only build the layer. */
const NO_SESSION_SDK: ClaudeCodeSdk = {
  query: () => {
    throw new Error("no session in this test");
  },
  sessionMessages: () => Promise.resolve([]),
  sessionInfo: () => Promise.resolve(undefined),
  subagentMessages: () => Promise.resolve([]),
  listSubagents: () => Promise.resolve([]),
};

/** A lister that answers without starting anything, and the folders it was asked with. */
const listing = (
  answer: () => Promise<readonly ModelInfo[]>,
): ClaudeCodeModelLister & { readonly asked: unknown[] } => {
  const asked: unknown[] = [];
  const lister = ({ env }: ClaudeCodeModelListRequest) => {
    asked.push(env?.["CLAUDE_CONFIG_DIR"]);
    return answer();
  };
  return Object.assign(lister, { asked });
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
          claudeCodeHarness({
            controlTimeout: "2 seconds",
            sdk: NO_SESSION_SDK,
            ...options,
          }),
        ),
      ),
    ),
  );

const levelsByModel = (models: readonly HarnessModelView[]): string[] =>
  models.map(
    (model) => `${model.id}: ${levelsOf(model.optionDescriptors?.[0])}`,
  );

describe("an instance's catalogue carries the CLI's effort levels (fun, R1-L6)", () => {
  test("an aliasing instance's models take what the CLI says, asked with the instance's folder; one the CLI does not name takes none; a pill's level reaches the session or is refused visibly", async () => {
    const modelLister = listing(() => Promise.resolve(ROWS));
    const built = await instanceOf({
      modelLister,
      configDir: "/cc/zai",
      models: [
        { id: "opus" },
        { id: "claude-haiku-4-5" },
        { id: "claude-sonnet-4-6" },
        // Not in the CLI's answer, as on a config folder no session has run in yet: nothing
        // is known of its levels, and bit says nothing of its own (fup, item 1).
        { id: "claude-sonnet-5" },
        { id: "claude-opus-9" },
      ],
      defaultModel: "opus",
    });
    expect(modelLister.asked).toEqual(["/cc/zai"]);
    // Its own catalogue stays the instance's (the aliases), in its order.
    expect(levelsByModel(built.instance.models)).toEqual([
      "opus: effort default,low,medium,high,xhigh,max",
      "claude-haiku-4-5: none",
      "claude-sonnet-4-6: effort default,low,medium,high,max",
      "claude-sonnet-5: none",
      "claude-opus-9: none",
    ]);
    expect(built.instance.notice).toBeUndefined();
    expect(built.instance.catalogueRead).toBe(true);
    expect(built.thinking("opus", "xhigh")).toEqual({
      options: [{ id: "effort", value: "xhigh" }],
      dropped: [],
    });
    // A level the model does not offer falls back to its default, which is not sent; the
    // settings refuse it where it is set.
    expect(built.thinking("claude-sonnet-4-6", "xhigh")).toEqual({
      options: [{ id: "effort", value: "default" }],
      // Named, for the caller to log (fun fix 1, L5): it used to fall back in silence.
      dropped: ["thinking:xhigh"],
    });
    expect(built.thinking("claude-haiku-4-5", "low").dropped).toEqual([
      "thinking:low",
    ]);
  });

  test("a CLI that cannot be asked offers no list of bit's: the default alone with no levels, unread, and the instance says so; a stored level runs as stored (fup, item 1)", async () => {
    const built = await instanceOf({
      modelLister: listing(() => Promise.reject(new Error("no CLI"))),
    });
    // The CLI's own pick, nothing known of it (fuq, R1-L6): no model of bit's.
    expect(levelsByModel(built.instance.models)).toEqual(["default: none"]);
    expect(built.instance.catalogueRead).toBe(false);
    expect(built.instance.notice ?? "").toContain(
      "could not be asked which models it offers",
    );
    // Not checked, not dropped: the CLI decides.
    expect(built.thinking("claude-opus-5", "high")).toEqual({
      options: [{ id: "effort", value: "high" }],
      dropped: [],
    });
    expect(built.thinking("default", "default")).toEqual({
      options: undefined,
      dropped: [],
    });
  });

  test("an aliasing instance whose CLI cannot be asked offers the operator's catalogue, with no levels", async () => {
    const built = await instanceOf({
      modelLister: listing(() => Promise.reject(new Error("no CLI"))),
      models: [
        { id: "sonnet", label: "GLM-5.3 Flash" },
        { id: "opus", label: "GLM-5.3" },
      ],
    });
    expect(built.instance.models).toEqual([
      { id: "sonnet", label: "GLM-5.3 Flash" },
      { id: "opus", label: "GLM-5.3" },
    ]);
    expect(built.instance.catalogueRead).toBe(false);
  });

  test("no lister: never asked, unread, the default alone, and nothing to say about it", async () => {
    const built = await instanceOf({});
    expect(built.instance.models).toEqual([{ id: "default" }]);
    expect(built.instance.catalogueRead).toBe(false);
    expect(built.instance.notice).toBeUndefined();
  });
});

/** One row as the CLI writes it. */
const row = (
  value: string,
  levels: readonly string[] | "none",
  resolvedModel: string = value,
): ModelInfo => ({
  value,
  resolvedModel,
  displayName: value,
  description: "",
  ...(levels === "none"
    ? {}
    : { supportsEffort: true, supportedEffortLevels: [...levels] as never }),
});

const FIVE = ["low", "medium", "high", "xhigh", "max"] as const;

describe("the levels are the CLI's, as it names them (fun fix 1, L1: E3–E5; fup, item 1)", () => {
  test("two levels, none, and a level bit has no name for, each as the CLI says", async () => {
    const built = await instanceOf({
      modelLister: listing(() =>
        Promise.resolve([
          row("claude-sonnet-5", FIVE),
          row("claude-opus-5-5", ["low", "high"]),
          row("claude-sonnet-5-5", "none"),
          // A level bit has no label for is still the CLI's, shown as it spells it.
          row("claude-haiku-5-5", ["low", "turbo"]),
        ]),
      ),
    });
    expect(levelsByModel(built.instance.models)).toEqual([
      // A CLI that gives no `default` row: its pick is still the default, nothing known.
      "default: none",
      "claude-sonnet-5: effort default,low,medium,high,xhigh,max",
      "claude-opus-5-5: effort default,low,high",
      "claude-sonnet-5-5: none",
      "claude-haiku-5-5: effort default,low,turbo",
    ]);
    const haiku = built.instance.models.find(
      (model) => model.id === "claude-haiku-5-5",
    )?.optionDescriptors?.[0];
    expect(
      haiku?.type === "select"
        ? haiku.options.map((choice) => choice.label)
        : [],
    ).toEqual(["Default", "Low", "turbo"]);
  });
});

/** What 2.1.346 answered for the stock folder (bit_evidence/fun/fix1/probe). */
const STOCK_ROWS: readonly ModelInfo[] = [
  row("default", FIVE, "claude-opus-5-5"),
  row("opus", FIVE, "claude-opus-5-5"),
  row("claude-fable-5-2", FIVE),
  row("sonnet", FIVE, "claude-sonnet-5-5"),
  row("haiku", FIVE, "claude-haiku-5-5"),
  row("fable", FIVE, "claude-fable-5-1"),
  row("claude-haiku-4-5-20251001", "none"),
  row("claude-sonnet-5", FIVE),
  row("claude-opus-5", FIVE),
  row("claude-opus-4-6", ["low", "medium", "high", "max"]),
  row("claude-sonnet-4-6", ["low", "medium", "high", "max"]),
];

describe("a stock instance offers the models its CLI lists, as it lists them (fun fix 1, L4; fup, item 1)", () => {
  test("the CLI's rows in its order, each under its own value, the default first; nothing bit wrote down is added", async () => {
    const built = await instanceOf({
      modelLister: listing(() => Promise.resolve(STOCK_ROWS)),
    });
    expect(levelsByModel(built.instance.models)).toEqual([
      // The CLI's own `default` row, first: its pick, with its levels (fuq, R1-L6).
      "default: effort default,low,medium,high,xhigh,max",
      "opus: effort default,low,medium,high,xhigh,max",
      "claude-fable-5-2: effort default,low,medium,high,xhigh,max",
      "sonnet: effort default,low,medium,high,xhigh,max",
      "haiku: effort default,low,medium,high,xhigh,max",
      "fable: effort default,low,medium,high,xhigh,max",
      "claude-haiku-4-5-20251001: none",
      "claude-sonnet-5: effort default,low,medium,high,xhigh,max",
      "claude-opus-5: effort default,low,medium,high,xhigh,max",
      "claude-opus-4-6: effort default,low,medium,high,max",
      "claude-sonnet-4-6: effort default,low,medium,high,max",
    ]);
    // An alias says which model it is, as the CLI resolved it.
    expect(
      built.instance.models
        .filter((model) => model.reportedAs !== undefined)
        .map((model) => `${model.id}=${model.reportedAs}`),
    ).toEqual([
      "opus=claude-opus-5-5",
      "sonnet=claude-sonnet-5-5",
      "haiku=claude-haiku-5-5",
      "fable=claude-fable-5-1",
    ]);
    expect(built.instance.notice).toBeUndefined();
  });

  test("the CLI's `default` row is the default, by its value, named and levelled as the CLI gives it, and claims no model of its own (fuq, R1-L6)", async () => {
    const built = await instanceOf({
      modelLister: listing(() =>
        Promise.resolve([
          {
            ...row("default", ["low", "high"], "claude-opus-5-5"),
            displayName: "Default (recommended)",
          },
          ...STOCK_ROWS.slice(1),
        ]),
      ),
    });
    expect(built.instance.defaultModel).toBe("default");
    expect(built.instance.models[0]).toEqual({
      id: "default",
      label: "Default (recommended)",
      // What it runs, said apart from `reportedAs` (round fallback1).
      runs: "claude-opus-5-5",
      optionDescriptors: [
        {
          id: "effort",
          label: "Thinking",
          type: "select",
          options: [
            { id: "default", label: "Default", isDefault: true },
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
        },
      ],
    });
    // A full id the default resolves to is still the alias's alone, with its levels.
    expect(built.thinking("claude-opus-5-5", "max")).toEqual({
      options: [{ id: "effort", value: "max" }],
      dropped: [],
    });
    expect(built.thinking("default", "high").options).toEqual([
      { id: "effort", value: "high" },
    ]);
  });

  test("a goal saved under the full id an alias resolves to finds the alias's row and its levels, and still sends that id", async () => {
    const built = await instanceOf({
      modelLister: listing(() => Promise.resolve(STOCK_ROWS)),
    });
    expect(built.thinking("claude-opus-5-5", "high")).toEqual({
      options: [{ id: "effort", value: "high" }],
      dropped: [],
    });
    expect(built.thinking("claude-haiku-5-5", "xhigh")).toEqual({
      options: [{ id: "effort", value: "xhigh" }],
      dropped: [],
    });
    expect(built.thinking("opus", "max")).toEqual({
      options: [{ id: "effort", value: "max" }],
      dropped: [],
    });
  });

  test("on a folder Claude Code has barely used, its aliases are what is offered, and a model it does not list takes no level (F-N1)", async () => {
    // What a folder no session has run in lists: its aliases only.
    const built = await instanceOf({
      modelLister: listing(() => Promise.resolve(STOCK_ROWS.slice(0, 6))),
    });
    expect(levelsByModel(built.instance.models)).toEqual([
      // The CLI's own pick, with its levels: nothing of bit's (fuq, R1-L6).
      "default: effort default,low,medium,high,xhigh,max",
      "opus: effort default,low,medium,high,xhigh,max",
      "claude-fable-5-2: effort default,low,medium,high,xhigh,max",
      "sonnet: effort default,low,medium,high,xhigh,max",
      "haiku: effort default,low,medium,high,xhigh,max",
      "fable: effort default,low,medium,high,xhigh,max",
    ]);
    // A goal saved under the full id an alias resolves to keeps its level.
    expect(built.thinking("claude-sonnet-5-5", "high").options).toEqual([
      { id: "effort", value: "high" },
    ]);
    expect(built.thinking("claude-opus-5", "high")).toEqual({
      options: undefined,
      dropped: ["thinking:high"],
    });
  });

  test("a goal saved as an undated id finds the CLI's dated row", async () => {
    const built = await instanceOf({
      modelLister: listing(() => Promise.resolve(STOCK_ROWS)),
    });
    expect(built.thinking("claude-haiku-4-5", "low").dropped).toEqual([
      "thinking:low",
    ]);
    expect(built.thinking("claude-opus-4-6", "max")).toEqual({
      options: [{ id: "effort", value: "max" }],
      dropped: [],
    });
  });

  test("on z.ai the operator's two models keep their labels and take the CLI's levels", async () => {
    // What the z.ai folder's CLI answered (bit_evidence/fun-review2/probe/raw-list.out).
    const ZAI_ROWS = [
      row("default", FIVE, "glm-5.3[1m]"),
      row("opus", FIVE, "glm-5.3"),
      row("fable", FIVE, "claude-fable-5-1"),
      row("sonnet", FIVE, "glm-5.3-flash"),
      row("haiku", FIVE, "glm-5.3-flash"),
    ];
    const built = await instanceOf({
      modelLister: listing(() => Promise.resolve(ZAI_ROWS)),
      configDir: "/cc/zai",
      models: [
        { id: "sonnet", label: "GLM-5.3 Flash" },
        { id: "opus", label: "GLM-5.3" },
      ],
    });
    expect(
      built.instance.models.map(
        (model) =>
          `${model.id} (${model.label ?? ""}): ${levelsOf(model.optionDescriptors?.[0])}`,
      ),
    ).toEqual([
      "sonnet (GLM-5.3 Flash): effort default,low,medium,high,xhigh,max",
      "opus (GLM-5.3): effort default,low,medium,high,xhigh,max",
    ]);
    expect(built.thinking("opus", "low").options).toEqual([
      { id: "effort", value: "low" },
    ]);
  });

  test("on z.ai with no catalogue of its own, the CLI's aliases are offered verbatim; a provider name two aliases share is not guessed", async () => {
    const built = await instanceOf({
      modelLister: listing(() =>
        Promise.resolve([
          row("default", FIVE, "glm-5.3[1m]"),
          row("opus", FIVE, "glm-5.3"),
          row("sonnet", FIVE, "glm-5.3-flash"),
          row("haiku", FIVE, "glm-5.3-flash"),
        ]),
      ),
      configDir: "/cc/zai",
      defaultModel: "sonnet",
    });
    expect(
      built.instance.models.map(
        (model) => `${model.id}=${model.reportedAs ?? ""}`,
      ),
    ).toEqual(["sonnet=glm-5.3-flash", "opus=glm-5.3", "haiku=glm-5.3-flash"]);
    expect(built.thinking("glm-5.3", "low").options).toEqual([
      { id: "effort", value: "low" },
    ]);
    expect(built.thinking("glm-5.3-flash", "low").dropped).toEqual([
      "thinking:low",
    ]);
  });

  test("the CLI's default row is its pick, not a model: a model only it resolves to is not offered", () => {
    expect(
      claudeCodeOfferedModels([
        row("default", FIVE, "claude-opus-5-5[1m]"),
        row("opus", FIVE, "claude-opus-5-5"),
      ]).map((model) => model.id),
    ).toEqual(["opus"]);
  });

  test("each model is named as the CLI names it", () => {
    expect(
      claudeCodeOfferedModels([
        { ...row("opus", "none", "claude-opus-5-5"), displayName: "Opus 5.5" },
        row("claude-opus-4-8", "none"),
        { ...row("sonnet", "none", "claude-sonnet-5-5"), displayName: " " },
      ]),
    ).toEqual([
      {
        id: "opus",
        label: "Opus 5.5",
        reportedAs: "claude-opus-5-5",
        runs: "claude-opus-5-5",
      },
      { id: "claude-opus-4-8", runs: "claude-opus-4-8" },
      {
        id: "sonnet",
        reportedAs: "claude-sonnet-5-5",
        runs: "claude-sonnet-5-5",
      },
    ]);
  });
});

/** Resolves after `ms`. */
const sleep = (ms: number) =>
  Effect.promise(() => new Promise((resolve) => setTimeout(resolve, ms)));

describe("the list is asked for when bit needs it (fup, item 1)", () => {
  const FRESH = STOCK_ROWS.slice(0, 6);

  /** A lister whose answers are `answers`, one per ask, the last repeated. */
  const answering = (
    ...answers: readonly (readonly ModelInfo[] | Error)[]
  ): ClaudeCodeModelLister & { readonly asked: unknown[] } => {
    let calls = 0;
    return listing(() => {
      const next = answers[Math.min(calls, answers.length - 1)];
      calls += 1;
      return next instanceof Error
        ? Promise.reject(next)
        : Promise.resolve(next ?? []);
    });
  };

  const withInstance = <A>(
    lister: ClaudeCodeModelLister & { readonly asked: unknown[] },
    body: (harness: AgentHarness["Service"]) => Effect.Effect<A>,
    reuse: Duration.Input = "100 millis",
  ): Promise<A> =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(AgentHarness, body).pipe(
          Effect.provide(
            claudeCodeHarness({
              controlTimeout: "2 seconds",
              sdk: NO_SESSION_SDK,
              modelLister: lister,
              modelListReuse: reuse,
            }),
          ),
        ),
      ),
    );

  test("an answer is reused inside the window and asked for again after it: no list is kept for the server's lifetime", async () => {
    const lister = answering(FRESH, STOCK_ROWS);
    const seen = await withInstance(lister, (harness) =>
      Effect.gen(function* () {
        const ids = () => harness.instance.models.map((model) => model.id);
        const atStart = ids();
        yield* harness.instance.refreshModels ?? Effect.void;
        const inside = { ids: ids(), asks: lister.asked.length };
        yield* sleep(150);
        const before = ids();
        yield* harness.instance.refreshModels ?? Effect.void;
        return {
          atStart,
          inside,
          before,
          after: ids(),
          asks: lister.asked.length,
        };
      }),
    );
    expect(seen.atStart).not.toContain("claude-opus-4-6");
    expect(seen.inside.asks).toBe(1);
    expect(seen.inside.ids).toEqual(seen.atStart);
    // Between asks the last answer stands; the next ask replaces it.
    expect(seen.before).toEqual(seen.atStart);
    expect(seen.asks).toBe(2);
    expect(seen.after).toContain("claude-opus-4-6");
  });

  test("asks that arrive together share one probe", async () => {
    let answered: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      answered = resolve;
    });
    let calls = 0;
    const lister = listing(async () => {
      calls += 1;
      if (calls > 1) await gate;
      return STOCK_ROWS;
    });
    const asks = await withInstance(lister, (harness) =>
      Effect.gen(function* () {
        yield* sleep(150);
        const ask = harness.instance.refreshModels ?? Effect.void;
        setTimeout(answered, 100);
        yield* Effect.all([ask, ask, ask, ask, ask], {
          concurrency: "unbounded",
        });
        return lister.asked.length;
      }),
    );
    // One at the start, one for the five.
    expect(asks).toBe(2);
  });

  test("an ask that fails after one that answered leaves the list unread, never the earlier answer standing in for it", async () => {
    const lister = answering(STOCK_ROWS, new Error("no CLI"));
    const seen = await withInstance(lister, (harness) =>
      Effect.gen(function* () {
        const before = harness.instance.models.length;
        yield* sleep(150);
        yield* harness.instance.refreshModels ?? Effect.void;
        return {
          before,
          after: levelsByModel(harness.instance.models),
          read: harness.instance.catalogueRead,
          notice: harness.instance.notice,
        };
      }),
    );
    expect(seen.before).toBe(11);
    expect(seen.after).toEqual(["default: none"]);
    expect(seen.read).toBe(false);
    expect(seen.notice ?? "").toContain("could not be asked");
  });

  test("a session's options are resolved against a fresh answer", async () => {
    const lister = answering(FRESH, STOCK_ROWS);
    const options = await withInstance(lister, (harness) =>
      Effect.gen(function* () {
        yield* sleep(150);
        return yield* resolveThinkingOptions(
          harness,
          "claude-opus-4-6",
          "max",
          "a worker",
        );
      }),
    );
    expect(options).toEqual([{ id: "effort", value: "max" }]);
  });

  test("the resolver asks the instance, and its listing reads the new answer through (fuo, N-L1)", async () => {
    const lister = answering(FRESH, STOCK_ROWS);
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resolver = yield* HarnessResolver;
          const ids = () =>
            (resolver.instances[0]?.instance.models ?? []).map(
              (model) =>
                `${model.id}${model.label === undefined ? "" : ` (${model.label})`}`,
            );
          const before = ids();
          yield* sleep(150);
          yield* askHarnessModels(resolver, "all");
          const { harness } = yield* resolver.resolve(undefined);
          return {
            before,
            after: ids(),
            picked: harness.instance.models.length,
            read: resolver.instances[0]?.instance.catalogueRead,
          };
        }).pipe(
          Effect.provide(
            Layer.fresh(
              harnessResolverLayer([
                {
                  driver: CLAUDE_CODE_DRIVER,
                  displayName: "Claude Code",
                  layer: claudeCodeHarness({
                    controlTimeout: "2 seconds",
                    sdk: NO_SESSION_SDK,
                    modelLister: lister,
                    modelListReuse: "100 millis",
                  }),
                  setup: "",
                  placeholder: STUB_INSTANCE,
                },
              ]),
            ),
          ),
          Effect.orDie,
        ),
      ),
    );
    expect(seen.before).not.toContain("claude-opus-4-6");
    expect(seen.after).toContain("claude-opus-4-6");
    expect(seen.picked).toBe(seen.after.length);
    expect(seen.read).toBe(true);
  });

  test("a failed ask is logged as a warning through the server's logger", async () => {
    const logged: string[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.asVoid(AgentHarness).pipe(
          Effect.provide(
            claudeCodeHarness({
              sdk: NO_SESSION_SDK,
              modelLister: listing(() => Promise.reject(new Error("no CLI"))),
            }),
          ),
          Effect.provide(
            Logger.layer([
              Logger.make<unknown, void>(({ message, logLevel }) => {
                logged.push(`${logLevel}: ${JSON.stringify(message)}`);
              }),
            ]),
          ),
        ),
      ),
    );
    expect(
      logged.filter((line) =>
        line.includes("Claude Code did not list its models"),
      ),
    ).toEqual([expect.stringMatching(/^Warn/u) as unknown as string]);
  });

  test("options for a model are resolved, never dropped, while the list is unread", async () => {
    const seen = await withInstance(
      listing(() => Promise.reject(new Error("no CLI"))),
      (harness) =>
        Effect.succeed(
          modelOptionsFor(harness, "claude-opus-5", [
            { id: "effort", value: "xhigh" },
            { id: "effort", value: "default" },
          ]),
        ),
    );
    expect(seen).toEqual({
      options: [{ id: "effort", value: "xhigh" }],
      dropped: [],
      fellBack: [],
    });
  });
});

/** Whether a process with this pid still exists (a zombie of ours is reaped by then). */
const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Waits, up to ten seconds, for `done`. */
const until = async (done: () => boolean): Promise<void> => {
  const deadline = Date.now() + 10_000;
  while (!done() && Date.now() < deadline) await Bun.sleep(20);
};

/** A built instance whose layer stays open while `body` runs: its background work goes on. */
const held = <A>(
  options: ClaudeCodeHarnessOptions,
  body: (harness: AgentHarness["Service"]) => Promise<A>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(AgentHarness, (harness) =>
        Effect.promise(() => body(harness)),
      ).pipe(
        Effect.provide(
          claudeCodeHarness({
            controlTimeout: "2 seconds",
            sdk: NO_SESSION_SDK,
            ...options,
          }),
        ),
      ),
    ),
  );

describe("the start's model list runs contained and leaves nothing behind (fun fix 1, M1)", () => {
  test("a lister that never answers is given up on at the bound, and the process it started is stopped and its record dropped", async () => {
    const records = mkdtempSync(join(tmpdir(), "bit-cc-models-"));
    const pids: number[] = [];
    const started = Date.now();
    const built = await instanceOf({
      recordDirectory: records,
      modelListTimeout: "300 millis",
      cliStopBounds: { terminateGrace: 500, killGrace: 500, poll: 20 },
      modelLister: ({ spawn, abortController }) => {
        // The reviewer's slow hook, as a process that outlives the bound.
        const child = spawn({
          command: "sleep",
          args: ["45"],
          env: { PATH: process.env["PATH"] },
          signal: abortController.signal,
        });
        const pid = (child as unknown as { pid?: number }).pid;
        if (pid !== undefined) pids.push(pid);
        return new Promise<never>(() => undefined);
      },
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(pids).toHaveLength(1);
    expect(running(pids[0] ?? 0)).toBe(false);
    expect(readdirSync(records)).toEqual([]);
    expect(built.instance.notice ?? "").toContain("could not be asked");
  });

  /** A lister whose CLI is `sleep 45`, which never exits by itself, and the pids it started. */
  const sleeper = (records: string) => {
    const pids: number[] = [];
    const lister: ClaudeCodeModelLister = ({ spawn, abortController }) => {
      const child = spawn({
        command: "sleep",
        args: ["45"],
        env: { PATH: process.env["PATH"] },
        signal: abortController.signal,
      });
      const pid = (child as unknown as { pid?: number }).pid;
      if (pid !== undefined) pids.push(pid);
      expect(readdirSync(records)).toHaveLength(1);
      return Promise.resolve(STOCK_ROWS);
    };
    return { pids, lister };
  };

  test("a lister that answers has its process stopped too, at the latest when the harness's scope closes (fur, item 5)", async () => {
    const records = mkdtempSync(join(tmpdir(), "bit-cc-models-"));
    const { pids, lister } = sleeper(records);
    const built = await instanceOf({
      recordDirectory: records,
      cliStopBounds: { terminateGrace: 500, killGrace: 500, poll: 20 },
      modelLister: lister,
    });
    expect(running(pids[0] ?? 0)).toBe(false);
    expect(readdirSync(records)).toEqual([]);
    expect(built.instance.notice).toBeUndefined();
  });

  test("an answered probe is answered at once and stopped once its grace to exit by itself has passed (fur, item 5)", async () => {
    const records = mkdtempSync(join(tmpdir(), "bit-cc-models-"));
    const { pids, lister } = sleeper(records);
    const seen = await held(
      {
        recordDirectory: records,
        cliStopBounds: { terminateGrace: 500, killGrace: 500, poll: 20 },
        modelListExitGrace: "300 millis",
        modelLister: lister,
      },
      async (harness) => {
        const atAnswer = running(pids[0] ?? 0);
        await until(() => readdirSync(records).length === 0);
        return {
          atAnswer,
          after: running(pids[0] ?? 0),
          notice: harness.instance.notice,
        };
      },
    );
    expect(seen).toEqual({ atAnswer: true, after: false, notice: undefined });
  });

  /** A probe CLI that registers itself as Claude Code does, then runs `then`. */
  const registering = (configDir: string, then: string) =>
    `mkdir -p '${configDir}/sessions'; ` +
    `printf '{"pid":%s,"startedAt":%s,"entrypoint":"sdk-ts"}' $$ $(date +%s%3N) > '${configDir}/sessions/'$$.json; ` +
    `: > '${configDir}/sessions/'$$.0a1b.key; ${then}`;

  test("an answered probe that exits by itself within the grace is never signalled, and what it removed itself stays removed (fur, item 5)", async () => {
    const records = mkdtempSync(join(tmpdir(), "bit-cc-models-"));
    const config = mkdtempSync(join(tmpdir(), "bit-cc-config-"));
    const pids: number[] = [];
    let child:
      { signalCode: string | null; exitCode: number | null } | undefined;
    const options: ClaudeCodeHarnessOptions = {
      recordDirectory: records,
      configDir: config,
      cliStopBounds: { terminateGrace: 500, killGrace: 500, poll: 20 },
      modelListExitGrace: "5 seconds",
      modelLister: ({ spawn, abortController }) => {
        const spawned = spawn({
          command: "sh",
          // Exits on its own a little after it answers, cleaning up as the CLI does.
          args: [
            "-c",
            registering(config, `sleep 0.3; rm -f '${config}/sessions/'$$.*`),
          ],
          env: { PATH: process.env["PATH"] },
          signal: abortController.signal,
        });
        child = spawned as unknown as typeof child;
        const pid = (spawned as unknown as { pid?: number }).pid;
        if (pid !== undefined) pids.push(pid);
        return new Promise((resolve) =>
          setTimeout(() => {
            resolve(STOCK_ROWS);
          }, 100),
        );
      },
    };
    await held(options, () => until(() => readdirSync(records).length === 0));
    expect(pids).toHaveLength(1);
    expect(child?.exitCode).toBe(0);
    expect(child?.signalCode).toBeNull();
    expect(readdirSync(join(config, "sessions"))).toEqual([]);
  });

  test("an answered probe still running after its grace is stopped, and only its own registry files are removed (fur, item 5)", async () => {
    const records = mkdtempSync(join(tmpdir(), "bit-cc-models-"));
    const config = mkdtempSync(join(tmpdir(), "bit-cc-config-"));
    mkdirSync(join(config, "sessions"));
    // Another CLI's, live (this test process) and dead (a pid nothing runs): never touched.
    const others = [
      `${String(process.pid)}.json`,
      `${String(process.pid)}.ffff.key`,
      "4194301.json",
    ];
    for (const name of others)
      writeFileSync(
        join(config, "sessions", name),
        JSON.stringify({
          pid: Number(name.split(".")[0]),
          startedAt: Date.now(),
        }),
      );
    const pids: number[] = [];
    const options: ClaudeCodeHarnessOptions = {
      recordDirectory: records,
      configDir: config,
      cliStopBounds: { terminateGrace: 300, killGrace: 500, poll: 20 },
      modelListExitGrace: "300 millis",
      modelLister: ({ spawn, abortController }) => {
        // Registers, then ignores the TERM it is sent, as the CLI does for about a second.
        const spawned = spawn({
          command: "sh",
          args: ["-c", registering(config, "trap '' TERM; sleep 45")],
          env: { PATH: process.env["PATH"] },
          signal: abortController.signal,
        });
        const pid = (spawned as unknown as { pid?: number }).pid;
        if (pid !== undefined) pids.push(pid);
        return new Promise((resolve) =>
          setTimeout(() => {
            resolve(STOCK_ROWS);
          }, 150),
        );
      },
    };
    const atAnswer = await held(options, async () => {
      const seen = readdirSync(join(config, "sessions")).sort();
      await until(() => readdirSync(records).length === 0);
      return seen;
    });
    const pid = String(pids[0] ?? 0);
    expect(atAnswer).toEqual(
      [...others, `${pid}.json`, `${pid}.0a1b.key`].sort(),
    );
    expect(running(pids[0] ?? 0)).toBe(false);
    expect(readdirSync(join(config, "sessions")).sort()).toEqual(
      [...others].sort(),
    );
  });
});

describe("the real lister's probe (fuo, N-L3: R1, R2)", () => {
  test("runs the folder's user settings with every hook, plugin and MCP server off and no transcript, spawns through bit's containment, sends nothing and is closed", async () => {
    const seen: {
      options?: Record<string, unknown>;
      pendingWhileAsked?: boolean;
      closed: boolean;
    } = { closed: false };
    let first: Promise<IteratorResult<unknown>> | undefined;
    const query = (({
      prompt,
      options,
    }: {
      prompt: AsyncIterable<unknown>;
      options: Record<string, unknown>;
    }) => {
      seen.options = options;
      return {
        supportedModels: async () => {
          // The prompt stream yields no message while the CLI is asked: no model call.
          let settled = false;
          first = prompt[Symbol.asyncIterator]().next();
          void first.then(() => {
            settled = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          seen.pendingWhileAsked = !settled;
          return STOCK_ROWS;
        },
        close: () => {
          seen.closed = true;
        },
      };
    }) as unknown as Parameters<typeof claudeCodeModelListerOf>[0];
    const spawn = (() => {
      throw new Error("not started in this test");
    }) as ClaudeCodeModelListRequest["spawn"];
    const abortController = new AbortController();
    const rows = await claudeCodeModelListerOf(query)({
      env: { CLAUDE_CONFIG_DIR: "/cc/young", PATH: "/usr/bin" },
      spawn,
      abortController,
    });
    expect(rows).toBe(STOCK_ROWS);
    const options = seen.options ?? {};
    // R2: bit's own spawn, so the CLI runs in its scope and under its record.
    expect(options["spawnClaudeCodeProcess"]).toBe(spawn);
    expect(options["abortController"]).toBe(abortController);
    // R1: hooks off; the user settings (the model mapping) still read.
    expect(options["extraArgs"]).toEqual({
      settings: JSON.stringify({ disableAllHooks: true }),
    });
    expect(options["settingSources"]).toEqual(["user"]);
    expect({
      plugins: options["plugins"],
      strictMcpConfig: options["strictMcpConfig"],
      mcpServers: options["mcpServers"],
      persistSession: options["persistSession"],
    }).toEqual({
      plugins: [],
      strictMcpConfig: true,
      mcpServers: {},
      persistSession: false,
    });
    expect(
      (options["env"] as Record<string, string | undefined>)[
        "CLAUDE_CONFIG_DIR"
      ],
    ).toBe("/cc/young");
    expect(seen.pendingWhileAsked).toBe(true);
    expect(seen.closed).toBe(true);
    // Released once answered: the stream ends without having yielded.
    expect(await first).toEqual({ done: true, value: undefined });
  });
});

/**
 * The guard H1 asked for (fun fix 1): a test builds its SDK by spreading the real one, and
 * when the model probe hung off it, every such test started the real CLI with the
 * operator's hooks. The probe is now a separate option with no default; nothing reachable
 * from a spread of the real SDK starts a CLI when a layer is built.
 */
describe("a spread of the real SDK never starts a CLI (fun fix 1, H1)", () => {
  test("the real SDK carries no model lister, and a layer built from a spread of it writes nothing into the instance's folder", async () => {
    expect(Object.keys(liveClaudeCodeSdk)).not.toContain("supportedModels");
    expect(
      Object.values(liveClaudeCodeSdk).some(
        (value) => value === liveClaudeCodeModelLister,
      ),
    ).toBe(false);
    // A CLI started with this folder writes `.claude.json` into it on its first run. Every
    // way a test hands the layer an SDK — a spread of the real one, the real one itself, or
    // none, so the layer picks its own — and with or without a catalogue of its own (fuo,
    // N-L3: R6, where the guard covered the spread alone).
    const ways: readonly (readonly [string, ClaudeCodeHarnessOptions])[] = [
      ["a spread", { sdk: { ...liveClaudeCodeSdk } }],
      ["the real SDK", { sdk: liveClaudeCodeSdk }],
      ["no SDK", {}],
      ["no SDK, its own catalogue", { models: [{ id: "opus" }] }],
    ];
    const folders = ways.map(([way]) => ({
      way,
      folder: mkdtempSync(join(tmpdir(), "bit-cc-spread-")),
    }));
    for (const [index, [, options]] of ways.entries()) {
      const folder = folders[index]?.folder ?? "";
      await Effect.runPromise(
        Effect.scoped(
          Effect.map(
            AgentHarness,
            (harness) => harness.instance.models.length,
          ).pipe(
            Effect.provide(
              claudeCodeHarness({ ...options, configDir: folder }),
            ),
          ),
        ),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(
      folders.map(
        ({ way, folder }) => `${way}: ${readdirSync(folder).join(",")}`,
      ),
    ).toEqual(ways.map(([way]) => `${way}: `));
  });

  test("only the server passes the real lister", () => {
    const root = join(import.meta.dir, "..");
    const users = [...new Bun.Glob("**/*.ts").scanSync({ cwd: root })]
      .filter((file) => file !== "harness/claudeCodeModels.test.ts")
      .filter((file) =>
        readFileSync(join(root, file), "utf8").includes(
          "liveClaudeCodeModelLister",
        ),
      )
      .sort();
    expect(users).toEqual(["harness/claudeCodeClient.ts", "main.ts"]);
  });
});

describe("a stored level the model no longer offers is logged where it falls back (fun fix 1, L5)", () => {
  test("a run's and a pill's level fall back to the default, which is what is passed on, and each says so", async () => {
    const logged: string[] = [];
    const capture = Logger.make<unknown, void>(({ message, logLevel }) => {
      logged.push(`${logLevel}: ${JSON.stringify(message)}`);
    });
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* AgentHarness;
          const stored = yield* resolveSessionModelOptions(
            harness,
            "claude-opus-4-6",
            [{ id: "effort", value: "xhigh" }],
            "the run",
          );
          const pill = yield* resolveThinkingOptions(
            harness,
            "claude-opus-4-6",
            "xhigh",
            "a worker",
          );
          const offered = yield* resolveThinkingOptions(
            harness,
            "claude-opus-4-6",
            "max",
            "a worker",
          );
          return { stored, pill, offered };
        }).pipe(
          Effect.provide(
            claudeCodeHarness({
              sdk: NO_SESSION_SDK,
              modelLister: listing(() => Promise.resolve(STOCK_ROWS)),
            }),
          ),
          Effect.provide(Logger.layer([capture])),
        ),
      ),
    );
    expect(seen.stored).toEqual([{ id: "effort", value: "default" }]);
    expect(seen.pill).toEqual([{ id: "effort", value: "default" }]);
    expect(seen.offered).toEqual([{ id: "effort", value: "max" }]);
    const warnings = logged.filter((line) => line.startsWith("Warn"));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain(
      "the run named a value its model does not offer; it runs at the model's default",
    );
    expect(warnings[0]).toContain("effort:xhigh");
    expect(warnings[1]).toContain(
      "a worker's thinking level is not one its model offers; it runs at the model's default",
    );
  });
});

describe("a stored reply is named for the model that ran it (Follow-ups T, B; fuq review 1, Q1-L1)", () => {
  /** z.ai's rows as its CLI lists them: two pairs of entries resolve to one model each. */
  const ZAI_ROWS: readonly ModelInfo[] = [
    row("default", FIVE, "glm-5.3[1m]"),
    row("opus", FIVE, "glm-5.3"),
    row("sonnet", FIVE, "glm-5.3-flash"),
    row("haiku", FIVE, "glm-5.3-flash"),
  ];

  /** One stored reply per model, as the CLI's transcript names them: the provider's. */
  const stored = (...models: readonly string[]) =>
    models.map((model, index) => ({
      type: "assistant" as const,
      uuid: `u${String(index)}`,
      session_id: "s",
      message: {
        id: `msg_${String(index)}`,
        model,
        content: [{ type: "text", text: `on ${model}` }],
        usage: { input_tokens: 5, output_tokens: 1 },
      },
      parent_tool_use_id: null,
      parent_agent_id: null,
    }));

  /** A server that has just started: it holds no session, and its CLI lists `rows`. */
  const restarted = <A, E>(
    rows: readonly ModelInfo[],
    transcript: ReturnType<typeof stored>,
    body: (harness: AgentHarness["Service"]) => Effect.Effect<A, E>,
  ): Promise<A> =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(AgentHarness, body).pipe(
          Effect.provide(
            claudeCodeHarness({
              controlTimeout: "2 seconds",
              configDir: "/cc/zai",
              sdk: {
                ...NO_SESSION_SDK,
                sessionMessages: () =>
                  Promise.resolve(transcript as never as []),
              },
              modelLister: listing(() => Promise.resolve(rows)),
            }),
          ),
          Effect.orDie,
        ),
      ),
    );

  const replayed = (harness: AgentHarness["Service"]) =>
    Effect.map(
      harness.messages("00000000-0000-4000-8000-00000000f0a1"),
      (entries) => entries.map((entry) => entry.model ?? "-"),
    );

  test("a reply reads as the transcript spells it, never as an alias the CLI's list resolves to it (operator's option A, 2026-12-19)", async () => {
    // Before Follow-ups T this read back as `opus`/`haiku` (the entry declared last), or
    // as whichever alias the session had chosen by the time of the read.
    const names = await restarted(
      ZAI_ROWS,
      stored("glm-5.3", "glm-5.3-flash", "glm-5.3[1m]"),
      replayed,
    );
    expect(names).toEqual(["glm-5.3", "glm-5.3-flash", "glm-5.3[1m]"]);
  });

  test("a reply's parts keep the transcript's model too", async () => {
    const parts = await restarted(ZAI_ROWS, stored("glm-5.3"), (harness) =>
      Effect.map(
        harness.messages("00000000-0000-4000-8000-00000000f0a1"),
        (entries) =>
          entries.flatMap((entry) =>
            entry.parts.map((part) =>
              "model" in part ? (part.model ?? "-") : "-",
            ),
          ),
      ),
    );
    expect(parts).toEqual(["glm-5.3"]);
  });

  // The CLI's list still maps a measured call back to its entry for the context meter,
  // which compares it with the session's catalogue model (Q1-L1: without `declare`, this
  // reads `glm-5.3`).
  test("the context read after a restart names its measured call by the stored choice too (item 1)", async () => {
    const used = await restarted(ZAI_ROWS, stored("glm-5.3"), (harness) =>
      Effect.map(
        harness.contextUsage("00000000-0000-4000-8000-00000000f0a2", {
          model: "default",
          breakdown: false,
        }),
        (usage) => usage.usedModel,
      ),
    );
    expect(used).toBe("default");
  });
});

/*
 * er fix 1, L1: a CLI that cannot list its models is reported once, not on every ask —
 * again only after a listing has succeeded in between — and as the harness's (R1-N2).
 */
describe("a model listing that fails is reported once per run of failures (er fix 1, L1)", () => {
  test("three failed asks, one event tagged source: harness; a success, then a failure, a second", async () => {
    const probe = await reportingProbe();
    let failing = true;
    const modelLister = listing(() =>
      failing
        ? Promise.reject(new Error("the CLI was killed (SIGKILL)"))
        : Promise.resolve(ROWS),
    );
    const unlisted = async () =>
      (await probe.events()).filter((event) =>
        JSON.stringify(event).includes("did not list its models"),
      );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const harness = yield* AgentHarness;
            const ask = Effect.andThen(
              Effect.sleep("5 millis"),
              harness.instance.refreshModels ?? Effect.void,
            );
            const reported = Effect.promise(unlisted);
            yield* ask;
            yield* ask;
            yield* ask;
            expect(modelLister.asked.length).toBeGreaterThanOrEqual(3);
            const once = yield* reported;
            expect(once).toHaveLength(1);
            expect(once[0]?.["level"]).toBe("warning");
            expect(once[0]?.["tags"]).toMatchObject({
              source: "harness",
              instance: "cc-unlisted",
            });
            failing = false;
            yield* ask;
            failing = true;
            yield* ask;
            yield* ask;
            expect(yield* reported).toHaveLength(2);
          }).pipe(
            Effect.provide(
              claudeCodeHarness({
                controlTimeout: "2 seconds",
                sdk: NO_SESSION_SDK,
                instanceId: "cc-unlisted" as never,
                modelLister,
                modelListReuse: "1 millis",
              }),
            ),
          ),
        ).pipe(Effect.provide(probe.layer)),
      );
    } finally {
      await probe.close();
    }
  });
});
