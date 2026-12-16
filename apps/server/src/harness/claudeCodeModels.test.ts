/**
 * Which Claude Code models an instance offers and which take an effort level (fun, R1-L6,
 * fix 1, L4, and fuo, N-L2): what the instance's CLI says in `supportedModels()`, read at
 * its start by the lister the server passes and again by each session's CLI, decides every
 * model it names, and bit's written list fills the gaps — the whole of it when the CLI
 * cannot be asked, and then the instance says so on the picker. A pill's thinking reaches
 * the SDK as `effort` for every model the CLI takes one on, an alias and a dated id included.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelInfo, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessModelView, ModelOptionDescriptor } from "@bit/contracts";
import { Effect, Layer, Logger } from "effect";

import { AgentHarness } from "./agentHarness";
import {
  CLAUDE_CODE_MODELS,
  claudeCodeEffortDescriptor,
  claudeCodeHarness,
  claudeCodeModelListerOf,
  claudeCodeOfferedModels,
  liveClaudeCodeModelLister,
  liveClaudeCodeSdk,
  newClaudeCodeSessionId,
  type ClaudeCodeHarnessOptions,
  type HarnessQuery,
  type ClaudeCodeModelListRequest,
  type ClaudeCodeModelLister,
  type ClaudeCodeSdk,
} from "./claudeCodeClient";
import { CLAUDE_CODE_DRIVER } from "./identity";
import { HarnessResolver, harnessResolverLayer } from "./resolver";
import { STUB_INSTANCE } from "./stubHarness";
import {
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
  test("an aliasing instance's models and the stock ids take what the CLI says, asked once with the instance's folder; a pill's level reaches the session or is refused visibly", async () => {
    const modelLister = listing(() => Promise.resolve(ROWS));
    const built = await instanceOf({
      modelLister,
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
    expect(modelLister.asked).toEqual(["/cc/zai"]);
    // Its own catalogue stays the instance's (the aliases), in its order.
    expect(levelsByModel(built.instance.models)).toEqual([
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
    expect(built.thinking("claude-sonnet-4-6", "xhigh")).toEqual({
      options: [{ id: "effort", value: "default" }],
      // Named, for the caller to log (fun fix 1, L5): it used to fall back in silence.
      dropped: ["thinking:xhigh"],
    });
    expect(built.thinking("claude-haiku-4-5", "low").dropped).toEqual([
      "thinking:low",
    ]);
  });

  test("a CLI that cannot be asked leaves bit's written list, and the instance says so", async () => {
    const built = await instanceOf({
      modelLister: listing(() => Promise.reject(new Error("no CLI"))),
    });
    expect(built.instance.models.map((model) => model.id)).toEqual(
      CLAUDE_CODE_MODELS.map((model) => model.id),
    );
    expect(
      built.instance.models.find((model) => model.id === "claude-opus-5-5")
        ?.optionDescriptors?.[0]?.id,
    ).toBe("effort");
    expect(built.instance.notice ?? "").toContain(
      "did not say which models it offers",
    );
  });

  test("no lister: never asked, the written list, and nothing to say about it", async () => {
    const built = await instanceOf({});
    expect(built.instance.models.map((model) => model.id)).toEqual(
      CLAUDE_CODE_MODELS.map((model) => model.id),
    );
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

describe("when the CLI and bit's written list both name a model, the CLI decides (fun fix 1, L1: E3–E5)", () => {
  test("the CLI's levels replace the written ones, a row saying none removes them, and a level bit does not know is left out", async () => {
    const built = await instanceOf({
      modelLister: listing(() =>
        Promise.resolve([
          row("claude-sonnet-5", FIVE),
          // E3: written as five levels; the CLI says two.
          row("claude-opus-5-5", ["low", "high"]),
          // E4: written as five levels; the CLI says it takes none.
          row("claude-sonnet-5-5", "none"),
          // E5: a level this build cannot send is not offered.
          row("claude-haiku-5-5", ["low", "turbo"]),
        ]),
      ),
    });
    expect(levelsByModel(built.instance.models)).toEqual([
      "claude-sonnet-5: effort default,low,medium,high,xhigh,max",
      "claude-opus-5-5: effort default,low,high",
      "claude-sonnet-5-5: none",
      "claude-haiku-5-5: effort default,low",
      // Not named by the CLI: the written list's (fuo, N-L2).
      "claude-opus-5: effort default,low,medium,high,xhigh,max",
      "claude-sonnet-4-5: none",
      "claude-haiku-4-5: none",
    ]);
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

describe("a stock instance offers the models its CLI lists (fun fix 1, L4)", () => {
  test("the CLI's rows decide, under bit's ids where it has one, the default first; a written model the CLI does not list is offered after them, with its written levels (fuo, N-L2)", async () => {
    const built = await instanceOf({
      modelLister: listing(() => Promise.resolve(STOCK_ROWS)),
    });
    expect(levelsByModel(built.instance.models)).toEqual([
      "claude-sonnet-5: effort default,low,medium,high,xhigh,max",
      "claude-opus-5-5: effort default,low,medium,high,xhigh,max",
      "claude-fable-5-2: effort default,low,medium,high,xhigh,max",
      "claude-sonnet-5-5: effort default,low,medium,high,xhigh,max",
      "claude-haiku-5-5: effort default,low,medium,high,xhigh,max",
      "claude-fable-5-1: effort default,low,medium,high,xhigh,max",
      "claude-haiku-4-5: none",
      "claude-opus-5: effort default,low,medium,high,xhigh,max",
      "claude-opus-4-6: effort default,low,medium,high,max",
      "claude-sonnet-4-6: effort default,low,medium,high,max",
      // Written, not listed by this account's CLI: the written list fills the gap.
      "claude-sonnet-4-5: none",
    ]);
    expect(built.instance.notice).toBeUndefined();
  });

  test("on a folder Claude Code has barely used, a saved `claude-opus-5 @ high` is still offered and resolves to high (fuo, N-L2)", async () => {
    // What a folder no session has run in lists: its aliases only.
    const built = await instanceOf({
      modelLister: listing(() => Promise.resolve(STOCK_ROWS.slice(0, 6))),
    });
    expect(levelsByModel(built.instance.models)).toEqual([
      "claude-sonnet-5: effort default,low,medium,high,xhigh,max",
      "claude-opus-5-5: effort default,low,medium,high,xhigh,max",
      "claude-fable-5-2: effort default,low,medium,high,xhigh,max",
      "claude-sonnet-5-5: effort default,low,medium,high,xhigh,max",
      "claude-haiku-5-5: effort default,low,medium,high,xhigh,max",
      "claude-fable-5-1: effort default,low,medium,high,xhigh,max",
      "claude-opus-5: effort default,low,medium,high,xhigh,max",
      "claude-sonnet-4-5: none",
      "claude-haiku-4-5: none",
    ]);
    expect(built.thinking("claude-opus-5", "high")).toEqual({
      options: [{ id: "effort", value: "high" }],
      dropped: [],
    });
  });

  test("on z.ai the written aliases are the CLI's aliases, so its two models and their levels are unchanged", async () => {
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

  test("a default the CLI does not list is still offered first, with what bit's list says of it", async () => {
    const built = await instanceOf({
      modelLister: listing(() =>
        Promise.resolve(
          STOCK_ROWS.filter((each) => each.value !== "claude-sonnet-5"),
        ),
      ),
    });
    expect(levelsByModel(built.instance.models)[0]).toBe(
      "claude-sonnet-5: effort default,low,medium,high,xhigh,max",
    );
  });

  test("the CLI's default row is its pick, not a model: a model only it resolves to is not offered", () => {
    expect(
      claudeCodeOfferedModels(
        [{ id: "claude-opus-5-5" }],
        [
          row("default", FIVE, "claude-opus-5-5[1m]"),
          row("opus", FIVE, "claude-opus-5-5"),
        ],
      ).map((model) => model.id),
    ).toEqual(["claude-opus-5-5"]);
  });

  test("a written label stays the model's name; one only the CLI lists is named by its id", () => {
    expect(
      claudeCodeOfferedModels(
        [{ id: "claude-opus-5-5", label: "Opus 5.5" }],
        [row("opus", FIVE, "claude-opus-5-5"), row("claude-opus-4-8", FIVE)],
      ),
    ).toEqual([
      { id: "claude-opus-5-5", label: "Opus 5.5" },
      { id: "claude-opus-4-8" },
    ]);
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
    expect(built.instance.notice ?? "").toContain("did not say");
  });

  test("a lister that answers has its process stopped too, once it has", async () => {
    const records = mkdtempSync(join(tmpdir(), "bit-cc-models-"));
    const pids: number[] = [];
    const built = await instanceOf({
      recordDirectory: records,
      cliStopBounds: { terminateGrace: 500, killGrace: 500, poll: 20 },
      modelLister: ({ spawn, abortController }) => {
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
      },
    });
    expect(running(pids[0] ?? 0)).toBe(false);
    expect(readdirSync(records)).toEqual([]);
    expect(built.instance.notice).toBeUndefined();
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

const INIT = {
  type: "system",
  subtype: "init",
  model: "claude-sonnet-5",
  session_id: "s",
  uuid: "00000000-0000-4000-8000-000000000001",
} as unknown as SDKMessage;

const DONE = {
  type: "result",
  subtype: "success",
  is_error: false,
  duration_ms: 1,
  duration_api_ms: 1,
  num_turns: 1,
  result: "OK",
  total_cost_usd: 0,
  usage: { input_tokens: 1, output_tokens: 1 },
  modelUsage: {},
  permission_denials: [],
  session_id: "s",
  uuid: "00000000-0000-4000-8000-00000000ffff",
} as unknown as SDKMessage;

/**
 * A session whose CLI answers `supportedModels()` with `rows`, or with what `rows()` settles
 * to, counting the asks; `undefined`: a CLI that cannot be asked.
 */
const sessionSdk = (
  rows:
    readonly ModelInfo[] | (() => Promise<readonly ModelInfo[]>) | undefined,
) => {
  const asks: number[] = [];
  const sdk: ClaudeCodeSdk = {
    ...NO_SESSION_SDK,
    query: ({ prompt }) => {
      let pulled: (() => void) | undefined;
      const ready = new Promise<void>((resolve) => {
        pulled = resolve;
      });
      void (async () => {
        for await (const message of prompt)
          if (message !== undefined) pulled?.();
      })();
      const query: HarnessQuery = {
        setMcpServers: async () => ({}),
        interrupt: async () => undefined,
        stopTask: async () => undefined,
        getContextUsage: async () => ({ maxTokens: 200_000, apiUsage: null }),
        setModel: async () => undefined,
        applyFlagSettings: async () => undefined,
        ...(rows === undefined
          ? {}
          : {
              supportedModels: () => {
                asks.push(Date.now());
                return typeof rows === "function"
                  ? rows()
                  : Promise.resolve(rows);
              },
            }),
        close: () => undefined,
        [Symbol.asyncIterator]: async function* () {
          await ready;
          yield INIT;
          yield DONE;
        },
      };
      return query;
    },
  };
  return { sdk, asks };
};

/**
 * One session's turn on a fresh layer: the instance's list before it, when the turn is idle
 * and `settle` ms later, its notice before and after, and how long the turn took.
 */
const afterOneSession = (
  options: ClaudeCodeHarnessOptions,
  {
    settle = 20,
    logged,
  }: { readonly settle?: number; readonly logged?: string[] } = {},
) => {
  const run = Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* AgentHarness;
      const ids = () => harness.instance.models.map((model) => model.id);
      const before = ids();
      const noticeBefore = harness.instance.notice;
      const sessionId = newClaudeCodeSessionId();
      yield* harness.createSession({
        title: "bit: t",
        model: "claude-sonnet-5",
        directory: "/tmp/ws",
        sessionId,
      });
      const started = Date.now();
      yield* harness.prompt(sessionId, "go");
      yield* harness.waitForIdle(sessionId);
      const turn = Date.now() - started;
      const atIdle = ids();
      yield* Effect.promise(
        () => new Promise((resolve) => setTimeout(resolve, settle)),
      );
      return {
        before,
        atIdle,
        after: ids(),
        levels: levelsByModel(harness.instance.models),
        noticeBefore,
        noticeAfter: harness.instance.notice,
        turn,
      };
    }).pipe(
      Effect.provide(
        claudeCodeHarness({ controlTimeout: "2 seconds", ...options }),
      ),
      Effect.orDie,
    ),
  );
  return Effect.runPromise(
    logged === undefined
      ? run
      : run.pipe(
          Effect.provide(
            Logger.layer([
              Logger.make<unknown, void>(({ message, logLevel }) => {
                logged.push(`${logLevel}: ${JSON.stringify(message)}`);
              }),
            ]),
          ),
        ),
  );
};

describe("a session's own CLI refreshes the instance's list, for free (fun fix 1, L2)", () => {
  const FRESH = STOCK_ROWS.slice(0, 6);

  test("a folder whose start listed only its aliases offers the rest once a session's CLI lists them, asked once at its init", async () => {
    const { sdk, asks } = sessionSdk(STOCK_ROWS);
    const seen = await afterOneSession({
      sdk,
      modelLister: listing(() => Promise.resolve(FRESH)),
    });
    expect(seen.before).not.toContain("claude-opus-4-6");
    expect(seen.after).toContain("claude-opus-4-6");
    expect(asks).toHaveLength(1);
  });

  test("a shorter answer never takes models away", async () => {
    const { sdk } = sessionSdk(FRESH);
    const seen = await afterOneSession({
      sdk,
      modelLister: listing(() => Promise.resolve(STOCK_ROWS)),
    });
    expect(seen.after).toEqual(seen.before);
  });

  test("an instance with no lister never asks a session", async () => {
    const { sdk, asks } = sessionSdk(STOCK_ROWS);
    const seen = await afterOneSession({ sdk });
    expect(asks).toHaveLength(0);
    expect(seen.after).toEqual(seen.before);
  });
});

describe("the latest answer replaces the earlier one where it speaks, and every reader sees it (fuo)", () => {
  const FRESH = STOCK_ROWS.slice(0, 6);

  test("a list of the same length that names a new model is taken, and a model only the earlier one named stays (N-n2)", async () => {
    const latest = [
      ...FRESH.filter((each) => each.value !== "fable"),
      row("claude-opus-4-8", FIVE),
    ];
    expect(latest).toHaveLength(FRESH.length);
    const { sdk } = sessionSdk(latest);
    const seen = await afterOneSession({
      sdk,
      modelLister: listing(() => Promise.resolve(FRESH)),
    });
    expect(seen.before).not.toContain("claude-opus-4-8");
    expect(seen.after).toContain("claude-opus-4-8");
    expect(seen.after).toContain("claude-fable-5-1");
  });

  test("the latest answer decides the levels of every model it names; one it does not name keeps the earlier answer's (N-n2)", async () => {
    const { sdk } = sessionSdk([row("claude-opus-4-6", "none")]);
    const seen = await afterOneSession({
      sdk,
      modelLister: listing(() => Promise.resolve(STOCK_ROWS)),
    });
    expect(seen.levels).toContain("claude-opus-4-6: none");
    expect(seen.levels).toContain(
      "claude-sonnet-4-6: effort default,low,medium,high,max",
    );
    // Shorter, and nothing taken away.
    expect([...seen.after].sort()).toEqual([...seen.before].sort());
  });

  test("a start that failed shows bit's list and says so; a session's answer replaces both, and the notice goes (R3)", async () => {
    const { sdk } = sessionSdk(STOCK_ROWS);
    const seen = await afterOneSession({
      sdk,
      modelLister: listing(() => Promise.reject(new Error("no CLI"))),
    });
    expect(seen.noticeBefore ?? "").toContain("did not say");
    expect(seen.before).not.toContain("claude-opus-4-6");
    expect(seen.noticeAfter).toBeUndefined();
    expect(seen.after).toContain("claude-opus-4-6");
    // Nothing written is lost.
    for (const id of seen.before) expect(seen.after).toContain(id);
  });

  test("the refresh is never awaited: a late answer does not hold the turn, and lands when it comes (R4b)", async () => {
    const { sdk, asks } = sessionSdk(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            resolve(STOCK_ROWS);
          }, 600),
        ),
    );
    const seen = await afterOneSession(
      { sdk, modelLister: listing(() => Promise.resolve(FRESH)) },
      { settle: 900 },
    );
    expect(asks).toHaveLength(1);
    expect(seen.turn).toBeLessThan(400);
    expect(seen.atIdle).not.toContain("claude-opus-4-6");
    expect(seen.after).toContain("claude-opus-4-6");
  });

  test("a session that does not list its models is logged as a warning through the server's logger, and changes nothing (N-n1)", async () => {
    const logged: string[] = [];
    const { sdk } = sessionSdk(() => Promise.reject(new Error("no answer")));
    const seen = await afterOneSession(
      { sdk, modelLister: listing(() => Promise.resolve(FRESH)) },
      { logged },
    );
    expect(seen.after).toEqual(seen.before);
    expect(
      logged.filter((line) =>
        line.includes("a Claude Code session did not list its models"),
      ),
    ).toEqual([expect.stringMatching(/^Warn/u) as unknown as string]);
  });

  test("an instance with model labels takes a session's refresh too (N-L1)", async () => {
    const { sdk } = sessionSdk(STOCK_ROWS);
    const labelled = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resolver = yield* HarnessResolver;
          const ids = () =>
            (resolver.instances[0]?.instance.models ?? []).map(
              (model) =>
                `${model.id}${model.label === undefined ? "" : ` (${model.label})`}`,
            );
          const before = ids();
          const { harness } = yield* resolver.resolve(undefined);
          const sessionId = newClaudeCodeSessionId();
          yield* harness.createSession({
            title: "bit: t",
            model: "claude-sonnet-5",
            directory: "/tmp/ws",
            sessionId,
          });
          yield* harness.prompt(sessionId, "go");
          yield* harness.waitForIdle(sessionId);
          yield* Effect.promise(
            () => new Promise((resolve) => setTimeout(resolve, 20)),
          );
          return {
            before,
            after: ids(),
            picked: harness.instance.models.length,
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
                    sdk,
                    modelLister: listing(() => Promise.resolve(FRESH)),
                  }),
                  setup: "",
                  placeholder: STUB_INSTANCE,
                  modelLabels: { "claude-opus-4-6": "Opus 4.6" },
                },
              ]),
            ),
          ),
          Effect.orDie,
        ),
      ),
    );
    expect(labelled.before).not.toContain("claude-opus-4-6 (Opus 4.6)");
    expect(labelled.after).toContain("claude-opus-4-6 (Opus 4.6)");
    expect(labelled.picked).toBe(labelled.after.length);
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
