/**
 * Claude Code as one of several configured instances (`instanceConfig.ts`): its identity,
 * what each CLI it spawns is given, two of them in one process, a provider's retries, and
 * an aliasing provider's model spellings.
 *
 * Over a scripted SDK, like `claudeCodeClient.test.ts`: what is checked is what this harness
 * does with what the SDK says, and what it asks the SDK for.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  Options,
  SDKMessage,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { ENV_NAMES } from "@bit/env";
import { Context, Effect, Fiber, Layer, Stream } from "effect";

import { AgentHarness } from "./agentHarness";
import {
  claudeCodeHarness,
  modelOfApiUsage,
  newClaudeCodeSessionId,
  type ClaudeCodeHarnessOptions,
  type ClaudeContextUsage,
  type ClaudeCodeSdk,
  type HarnessQuery,
} from "./claudeCodeClient";
import { InstanceId } from "./identity";
import { readLearnedModelNames } from "./learnedModelNames";
import { workerHistorySdk } from "./claudeHistory";
import { liveClaudeCodeSdk } from "./claudeCodeClient";

interface Script {
  readonly messages?: readonly SDKMessage[];
  readonly transcript?: readonly SessionMessage[];
  readonly contextModel?: string;
  /** What the context read answers as `apiUsage`; `null` when absent. */
  readonly apiUsage?: ClaudeContextUsage["apiUsage"];
  /** Holds the stream open after the script, as a live conversation's CLI does. */
  readonly stayOpen?: boolean;
}

/** A `query()` that yields its script once the prompt is pulled, and the options it got. */
const scriptedSdk = (script: Script = {}) => {
  const launched: Options[] = [];
  const sdk: ClaudeCodeSdk = {
    query: ({ prompt, options }) => {
      launched.push(options);
      let pulled: (() => void) | undefined;
      const ready = new Promise<void>((resolve) => {
        pulled = resolve;
      });
      let release: (() => void) | undefined;
      const closed = new Promise<void>((resolve) => {
        release = resolve;
      });
      void (async () => {
        for await (const message of prompt)
          if (message !== undefined) pulled?.();
      })();
      const query: HarnessQuery = {
        setMcpServers: async () => ({}),
        interrupt: async () => undefined,
        stopTask: async () => undefined,
        getContextUsage: async () => ({
          maxTokens: 200_000,
          ...(script.contextModel === undefined
            ? {}
            : { model: script.contextModel }),
          apiUsage: script.apiUsage ?? null,
        }),
        setModel: async () => undefined,
        applyFlagSettings: async () => undefined,
        close: () => release?.(),
        [Symbol.asyncIterator]: async function* () {
          await ready;
          for (const message of script.messages ?? []) yield message;
          if (script.stayOpen === true) await closed;
        },
      };
      return query;
    },
    sessionMessages: () => Promise.resolve(script.transcript ?? []),
    sessionInfo: () => Promise.resolve(undefined),
    subagentMessages: () => Promise.resolve([]),
    listSubagents: () => Promise.resolve([]),
  };
  return { sdk, launched };
};

class Stock extends Context.Service<Stock, AgentHarness["Service"]>()(
  "test/Stock",
) {}
class Zai extends Context.Service<Zai, AgentHarness["Service"]>()("test/Zai") {}

const ZAI: ClaudeCodeHarnessOptions = {
  instanceId: InstanceId.make("cc-zai"),
  displayName: "Claude Code · z.ai",
  configDir: "/cc/zai",
  provider: "zai",
  models: [
    { id: "opus", label: "GLM-5.3" },
    { id: "sonnet", label: "GLM-5.3 Flash" },
  ],
  defaultModel: "sonnet",
  maxRetries: 1,
};

const withHarness = <A>(
  options: ClaudeCodeHarnessOptions,
  use: (harness: AgentHarness["Service"]) => Effect.Effect<A, unknown>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(AgentHarness, use).pipe(
        Effect.provide(
          claudeCodeHarness({ controlTimeout: "2 seconds", ...options }),
        ),
        Effect.orDie,
      ),
    ),
  );

/** One turn on `model`, its narration collected. */
const turn = (
  harness: AgentHarness["Service"],
  model: string,
  multiTurn = false,
) =>
  Effect.gen(function* () {
    const sessionId = newClaudeCodeSessionId();
    const ref = yield* harness.createSession({
      title: "bit: t",
      model,
      directory: "/tmp/ws",
      sessionId,
      ...(multiTurn ? { multiTurn: true } : {}),
    });
    const narration = yield* Effect.forkChild(
      Stream.runCollect(harness.sessionEvents(sessionId)),
    );
    yield* harness.prompt(sessionId, "go");
    yield* harness.waitForIdle(sessionId);
    if (multiTurn) return { sessionId, ref, narrated: [] };
    return { sessionId, ref, narrated: [...(yield* Fiber.join(narration))] };
  });

const init = (model: string): SDKMessage =>
  ({
    type: "system",
    subtype: "init",
    model,
    session_id: "s",
    uuid: "00000000-0000-4000-8000-000000000001",
  }) as unknown as SDKMessage;

const assistant = (model: string): SDKMessage =>
  ({
    type: "assistant",
    message: {
      id: "msg_1",
      role: "assistant",
      model,
      content: [{ type: "text", text: "OK" }],
      usage: { input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 1 },
    },
    parent_tool_use_id: null,
    session_id: "s",
    uuid: "00000000-0000-4000-8000-000000000002",
  }) as unknown as SDKMessage;

const success = {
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

describe("a configured instance", () => {
  test("is the instance the file named, with its catalogue and labels", async () => {
    const { sdk } = scriptedSdk();
    const instance = await withHarness({ ...ZAI, sdk }, (harness) =>
      Effect.succeed(harness.instance),
    );
    expect(String(instance.instanceId)).toBe("cc-zai");
    expect(String(instance.driver)).toBe("claude-code");
    expect(instance.displayName).toBe("Claude Code · z.ai");
    expect(instance.defaultModel).toBe("sonnet");
    // The default first, as for the stock list.
    expect(instance.models).toEqual([
      { id: "sonnet", label: "GLM-5.3 Flash" },
      { id: "opus", label: "GLM-5.3" },
    ]);
  });

  test("a configured model takes no level bit wrote down: only the CLI's answer gives one (fup, item 1)", async () => {
    const { sdk } = scriptedSdk();
    const instance = await withHarness(
      { sdk, models: [{ id: "claude-sonnet-5", label: "Sonnet" }] },
      (harness) => Effect.succeed(harness.instance),
    );
    expect(instance.defaultModel).toBe("claude-sonnet-5");
    expect(instance.models[0]?.label).toBe("Sonnet");
    expect(instance.models[0]?.optionDescriptors).toBeUndefined();
    // Never asked (no lister): unread, so a stored level runs as stored.
    expect(instance.catalogueRead).toBe(false);
  });

  test("provenance records the instance's provider, and the model as asked", async () => {
    const { sdk } = scriptedSdk();
    expect(
      await withHarness({ ...ZAI, sdk }, (harness) =>
        Effect.succeed(harness.modelProvenance("sonnet")),
      ),
    ).toEqual({ providerId: "zai", modelId: "sonnet" });
    expect(
      await withHarness({ sdk }, (harness) =>
        Effect.succeed(harness.modelProvenance("claude-sonnet-5")),
      ),
    ).toEqual({ providerId: "anthropic", modelId: "claude-sonnet-5" });
  });

  test("the operator's MCP servers are read from the instance's own .claude.json, the file its CLI reads them from (Follow-ups E, 3b)", async () => {
    const { sdk } = scriptedSdk();
    const configDir = mkdtempSync(join(tmpdir(), "bit-cc-operator-mcp-"));
    try {
      const file = join(configDir, ".claude.json");
      const read = () =>
        withHarness(
          { ...ZAI, configDir, sdk },
          (harness) => harness.operatorMcpServers,
        );
      expect(await read()).toEqual({ _tag: "listed", names: [], file });
      writeFileSync(
        file,
        JSON.stringify({ mcpServers: { caido: { command: "caido-mcp" } } }),
      );
      expect(await read()).toEqual({
        _tag: "listed",
        names: ["caido"],
        file,
      });
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});

describe("what each CLI is given", () => {
  test("the instance's folder and retry bound, on top of this process's environment", async () => {
    const { sdk, launched } = scriptedSdk({ messages: [success] });
    await withHarness({ ...ZAI, sdk }, (harness) => turn(harness, "sonnet"));
    const env = launched[0]?.env;
    expect(env?.["CLAUDE_CONFIG_DIR"]).toBe("/cc/zai");
    expect(env?.["CLAUDE_CODE_MAX_RETRIES"]).toBe("1");
    expect(env?.["PATH"]).toBe(process.env["PATH"]);
  });

  test("the CLI it spawns holds none of bit's settings, and keeps the instance's folder (goal port S1)", async () => {
    /*
     * Through the harness's own spawner, as the SDK reaches it: the environment the SDK
     * hands `spawnClaudeCodeProcess` is the instance's (`options.env`) over this process's,
     * which is where an operator's `HARNESS_INSTANCES` or `BIT_PASSWORD` would sit. The
     * spawned stand-in writes what it was given.
     */
    const dir = mkdtempSync(join(tmpdir(), "bit-cc-env-"));
    const out = join(dir, "env.txt");
    const base = scriptedSdk({ messages: [success] });
    const sdk: ClaudeCodeSdk = {
      ...base.sdk,
      query: (args) => {
        const spawn = args.options?.spawnClaudeCodeProcess;
        if (spawn === undefined)
          throw new Error("the harness spawned nothing itself");
        spawn({
          command: "sh",
          args: ["-c", `env > '${out}.part' && mv '${out}.part' '${out}'`],
          env: {
            ...args.options?.env,
            ...Object.fromEntries(
              ENV_NAMES.map((name) => [name, `bit-${name}`]),
            ),
          },
          signal: new AbortController().signal,
        });
        const inner = base.sdk.query(args);
        // The turn ends only once the stand-in has written what it was given (ST3c, item
        // 15). The session's close kills its CLI's process group, so a turn that ended
        // first — the script's one message is instant — raced the shell under load, and the
        // file was never written; the old 5 s wait after the turn was also bun's own test
        // timeout.
        return {
          ...inner,
          [Symbol.asyncIterator]: async function* () {
            const deadline = Date.now() + 20_000;
            while (!existsSync(out) && Date.now() < deadline)
              await Bun.sleep(20);
            yield* inner;
          },
        };
      },
    };
    try {
      await withHarness({ ...ZAI, sdk }, (harness) => turn(harness, "sonnet"));
      const names = readFileSync(out, "utf8")
        .split("\n")
        .map((line) => line.split("=")[0] ?? "");
      expect(ENV_NAMES.filter((name) => names.includes(name))).toEqual([]);
      expect(names).toContain("CLAUDE_CONFIG_DIR");
      expect(names).toContain("CLAUDE_CODE_MAX_RETRIES");
      expect(names).toContain("PATH");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("an instance with neither leaves the SDK's default environment alone", async () => {
    const { sdk, launched } = scriptedSdk({ messages: [success] });
    await withHarness({ sdk }, (harness) => turn(harness, "claude-sonnet-5"));
    expect(launched[0]?.env).toBeUndefined();
  });

  test("two instances in one process each launch on their own folder", async () => {
    const stock = scriptedSdk({ messages: [success] });
    const zai = scriptedSdk({ messages: [success] });
    // Each harness built as its own layer, as the resolver builds each candidate.
    const both = Layer.mergeAll(
      Layer.effect(
        Stock,
        Effect.map(AgentHarness, (harness) => harness),
      ).pipe(
        Layer.provide(
          claudeCodeHarness({ sdk: stock.sdk, controlTimeout: "2 seconds" }),
        ),
      ),
      Layer.effect(
        Zai,
        Effect.map(AgentHarness, (harness) => harness),
      ).pipe(
        Layer.provide(
          claudeCodeHarness({
            ...ZAI,
            sdk: zai.sdk,
            controlTimeout: "2 seconds",
          }),
        ),
      ),
    );
    const sessions = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const left = yield* Stock;
          const right = yield* Zai;
          const [a, b] = yield* Effect.all(
            [turn(left, "claude-haiku-4-5"), turn(right, "sonnet")],
            { concurrency: "unbounded" },
          );
          // Each holds its own session and not the other's.
          const crossed = yield* Effect.result(
            right.sessionStatus(a.sessionId),
          );
          return { a, b, crossed, ids: [left.instance, right.instance] };
        }).pipe(Effect.provide(both), Effect.orDie),
      ),
    );
    expect(stock.launched[0]?.env).toBeUndefined();
    expect(zai.launched[0]?.env?.["CLAUDE_CONFIG_DIR"]).toBe("/cc/zai");
    expect(sessions.ids.map((each) => String(each.instanceId))).toEqual([
      "claude-code",
      "cc-zai",
    ]);
    expect(sessions.crossed._tag).toBe("Failure");
  });
});

describe("a provider's retries", () => {
  test("each api_retry frame is a retry entry with its counters", async () => {
    const { sdk } = scriptedSdk({
      messages: [
        init("glm-5.3-flash"),
        {
          type: "system",
          subtype: "api_retry",
          attempt: 3,
          max_retries: 10,
          retry_delay_ms: 2_150,
          error_status: 429,
          error: "rate_limit",
          session_id: "s",
          uuid: "00000000-0000-4000-8000-000000000003",
        } as unknown as SDKMessage,
        success,
      ],
    });
    const { narrated } = await withHarness({ ...ZAI, sdk }, (harness) =>
      turn(harness, "sonnet"),
    );
    expect(
      narrated
        .map((entry) => entry.detail)
        .filter((detail) => detail._tag === "retry"),
    ).toEqual([
      {
        _tag: "retry",
        attempt: 3,
        maxRetries: 10,
        delayMs: 2_150,
        status: 429,
        error: "rate_limit",
      },
    ]);
  });
});

describe("an aliasing provider's model spellings", () => {
  const models = (narrated: readonly { readonly detail: unknown }[]) =>
    narrated
      .map((entry) => entry.detail as { _tag: string; model?: string })
      .filter((detail) => detail.model !== undefined)
      .map((detail) => `${detail._tag}:${String(detail.model)}`);

  test("a call's usage reads as the catalogue model the session was asked for; its reply keeps the provider's name (Follow-ups T, B)", async () => {
    const { sdk } = scriptedSdk({
      messages: [init("glm-5.3-flash"), assistant("glm-5.3-flash"), success],
    });
    const { narrated } = await withHarness({ ...ZAI, sdk }, (harness) =>
      turn(harness, "sonnet"),
    );
    // The meter compares the usage with the session's model; the turn's footer says the
    // model that ran it.
    expect(models(narrated)).toEqual(["reply:glm-5.3-flash", "usage:sonnet"]);
  });

  test("the provider's name of a model is on the catalogue, declared or once a session reported it (follow-ups A)", async () => {
    const declared = await withHarness(
      {
        ...ZAI,
        sdk: scriptedSdk().sdk,
        models: [
          { id: "opus", reportedAs: "glm-5.3" },
          { id: "sonnet", label: "GLM-5.3 Flash" },
        ],
      },
      (harness) => Effect.succeed(harness.instance.models),
    );
    expect(declared.map((entry) => entry.reportedAs)).toEqual([
      undefined,
      "glm-5.3",
    ]);

    const { sdk } = scriptedSdk({
      messages: [init("glm-5.3-flash"), assistant("glm-5.3-flash"), success],
    });
    const learned = await withHarness(
      { ...ZAI, sdk, models: [{ id: "sonnet" }, { id: "opus" }] },
      (harness) =>
        Effect.gen(function* () {
          const before = harness.instance.models.map(
            (entry) => entry.reportedAs,
          );
          yield* turn(harness, "sonnet");
          return {
            before,
            after: harness.instance.models.map((entry) => entry.reportedAs),
          };
        }),
    );
    expect(learned.before).toEqual([undefined, undefined]);
    expect(learned.after).toEqual(["glm-5.3-flash", undefined]);
  });

  test("a provider's name a session reported is kept for the next run: the picker and the meter map it, and a replay says it as it ran (follow-ups A review, M2; Follow-ups T, B)", async () => {
    const folder = mkdtempSync(join(tmpdir(), "bit-model-names-"));
    const file = join(folder, "cc-zai.json");
    try {
      const { sdk } = scriptedSdk({
        messages: [init("glm-5.3"), assistant("glm-5.3"), success],
      });
      await withHarness(
        {
          ...ZAI,
          sdk,
          models: [{ id: "sonnet" }, { id: "opus" }],
          learnedModelNamesFile: file,
        },
        (harness) => turn(harness, "opus"),
      );
      expect(readLearnedModelNames(file)).toEqual(
        new Map([["opus", "glm-5.3"]]),
      );

      // The next run: no session has said anything yet.
      const restarted = scriptedSdk({
        transcript: [
          {
            type: "assistant",
            uuid: "u1",
            session_id: "s",
            message: {
              id: "msg_1",
              model: "glm-5.3",
              content: [{ type: "text", text: "stored" }],
              usage: { input_tokens: 5, output_tokens: 1 },
            },
            parent_tool_use_id: null,
            parent_agent_id: null,
          },
        ],
      });
      const after = await withHarness(
        {
          ...ZAI,
          sdk: restarted.sdk,
          models: [{ id: "sonnet" }, { id: "opus" }],
          learnedModelNamesFile: file,
        },
        (harness) =>
          Effect.gen(function* () {
            const sessionId = newClaudeCodeSessionId();
            return {
              names: harness.instance.models.map((entry) => [
                entry.id,
                entry.reportedAs,
              ]),
              replayed: (yield* harness.messages(sessionId)).map(
                (entry) => entry.model,
              ),
              measured: (yield* harness.contextUsage(sessionId, {
                model: "opus",
                breakdown: false,
              })).usedModel,
            };
          }),
      );
      expect(after.names).toEqual([
        ["sonnet", undefined],
        ["opus", "glm-5.3"],
      ]);
      expect(after.replayed).toEqual(["glm-5.3"]);
      expect(after.measured).toBe("opus");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("a declared spelling does not rename a replayed reply after a restart: it reads as the transcript spells it (Follow-ups T, B)", async () => {
    const { sdk } = scriptedSdk({
      transcript: [
        {
          type: "assistant",
          uuid: "u1",
          session_id: "s",
          message: {
            id: "msg_1",
            model: "glm-5.3",
            content: [{ type: "text", text: "stored" }],
            usage: { input_tokens: 5, output_tokens: 1 },
          },
          parent_tool_use_id: null,
          parent_agent_id: null,
        },
      ],
    });
    const entries = await withHarness(
      {
        ...ZAI,
        sdk,
        models: [
          { id: "opus", label: "GLM-5.3", reportedAs: "glm-5.3" },
          { id: "sonnet", label: "GLM-5.3 Flash" },
        ],
      },
      (harness) => harness.messages(newClaudeCodeSessionId()),
    );
    expect(entries.map((entry) => entry.model)).toEqual(["glm-5.3"]);
    expect(
      entries.flatMap((entry) =>
        entry.parts.map((part) => (part as { model?: string }).model),
      ),
    ).toEqual(["glm-5.3"]);
  });

  test("a context read names the measured call by its catalogue model", async () => {
    const { sdk } = scriptedSdk({
      messages: [init("glm-5.3-flash"), assistant("glm-5.3-flash"), success],
      contextModel: "glm-5.3-flash",
      transcript: [
        {
          type: "assistant",
          uuid: "u1",
          session_id: "s",
          message: {
            id: "msg_1",
            model: "glm-5.3-flash",
            content: [{ type: "text", text: "OK" }],
            usage: { input_tokens: 10, output_tokens: 1 },
          },
          parent_tool_use_id: null,
          parent_agent_id: null,
        },
      ],
    });
    const usage = await withHarness({ ...ZAI, sdk }, (harness) =>
      Effect.gen(function* () {
        const { sessionId } = yield* turn(harness, "sonnet");
        return yield* harness.contextUsage(sessionId, {
          model: "sonnet",
          breakdown: false,
        });
      }),
    );
    // The turn closed its single-turn session, so this is the transcript's reading: the
    // stored call's provider name, in the catalogue's spelling.
    expect(usage.usedModel).toBe("sonnet");
  });

  test("a z.ai call's figure, stated only on message_delta, labels the live context read", async () => {
    // z.ai's frames as measured (slice 1 re-check): `message_start` and the `assistant`
    // frame carry zero usage, and only the `message_delta` stream event has the call's
    // prompt side, which `getContextUsage().apiUsage` equals.
    const zero = { input_tokens: 0, output_tokens: 0 };
    const stream = (event: unknown): SDKMessage =>
      ({
        type: "stream_event",
        event,
        parent_tool_use_id: null,
        session_id: "s",
        uuid: "00000000-0000-4000-8000-0000000000aa",
      }) as unknown as SDKMessage;
    const zeroAssistant = {
      ...(assistant("glm-5.3-flash") as unknown as Record<string, unknown>),
      message: {
        id: "msg_1",
        role: "assistant",
        model: "glm-5.3-flash",
        content: [{ type: "text", text: "OK" }],
        usage: zero,
      },
    } as unknown as SDKMessage;
    const figure = {
      input_tokens: 2_208,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 7_424,
      output_tokens: 5,
    };
    const { sdk } = scriptedSdk({
      messages: [
        init("glm-5.3-flash"),
        stream({
          type: "message_start",
          message: { id: "msg_1", model: "glm-5.3-flash", usage: zero },
        }),
        zeroAssistant,
        stream({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: figure,
        }),
        success,
      ],
      contextModel: "glm-5.3-flash",
      apiUsage: figure,
      stayOpen: true,
    });
    const usage = await withHarness({ ...ZAI, sdk }, (harness) =>
      Effect.gen(function* () {
        const { sessionId, ref } = yield* turn(harness, "sonnet", true);
        const read = yield* harness.contextUsage(sessionId, {
          model: "sonnet",
          breakdown: false,
        });
        yield* harness.endSession(ref);
        return read;
      }),
    );
    expect(usage.reading).toBe("measured");
    expect(usage.used).toBe(2_208 + 7_424 + 5);
    expect(usage.usedModel).toBe("sonnet");
  });

  test("a live session's context read names its catalogue model, not the provider's", async () => {
    const { sdk } = scriptedSdk({
      messages: [init("glm-5.3-flash"), assistant("glm-5.3-flash"), success],
      contextModel: "glm-5.3-flash",
      stayOpen: true,
    });
    const usage = await withHarness({ ...ZAI, sdk }, (harness) =>
      Effect.gen(function* () {
        const { sessionId, ref } = yield* turn(harness, "sonnet", true);
        const read = yield* harness.contextUsage(sessionId, {
          model: "sonnet",
          breakdown: false,
        });
        yield* harness.endSession(ref);
        return read;
      }),
    );
    expect(usage.model).toBe("sonnet");
    expect(usage.window).toBe(200_000);
  });
});

describe("an instance's session whose prompts are all bit's tagged messages (goal port P2, b383679)", () => {
  /*
   * Every message bit sends begins with `<bit_message kind="…">`, and the Agent SDK's
   * `firstPrompt` skips a user message that looks like a tag (`sdk-firstprompt-skips-
   * tagged-messages`). On a `configDir` instance the history is read by the worker, in a
   * child started on the instance's folder (`claudeHistory.ts`), so the transcript check
   * that keeps such a session resumable has to go through it too. Real worker, real SDK, a
   * transcript laid out as the CLI lays it out under a throwaway config folder.
   */
  const SESSION = "00000000-0000-4000-8000-0000000000b3";
  const scratch = mkdtempSync(join(tmpdir(), "bit-tagged-resume-"));
  const configDir = join(scratch, "config");
  const project = join(configDir, "projects", "-tmp-ws");
  mkdirSync(project, { recursive: true });
  const entry = (
    uuid: string,
    parent: string | null,
    type: "user" | "assistant",
    content: unknown,
  ) =>
    JSON.stringify({
      parentUuid: parent,
      isSidechain: false,
      type,
      message:
        type === "user"
          ? { role: "user", content }
          : {
              model: "glm-5.3-flash",
              id: `msg_${uuid.slice(-4)}`,
              type: "message",
              role: "assistant",
              content,
              stop_reason: "end_turn",
            },
      uuid,
      timestamp: "2026-11-20T09:00:00.000Z",
      cwd: "/tmp/ws",
      sessionId: SESSION,
      version: "2.1.310",
    });
  writeFileSync(
    join(project, `${SESSION}.jsonl`),
    [
      entry(
        "00000000-0000-4000-9000-0000000000b1",
        null,
        "user",
        '<bit_message kind="importer.opening">\nrules\n\nTHE OPERATOR\'S MESSAGE FOLLOWS.\n</bit_message>\n\nimport acme',
      ),
      entry(
        "00000000-0000-4000-9000-0000000000b2",
        "00000000-0000-4000-9000-0000000000b1",
        "assistant",
        [{ type: "text", text: "Imported." }],
      ),
      entry(
        "00000000-0000-4000-9000-0000000000b3",
        "00000000-0000-4000-9000-0000000000b2",
        "user",
        '<bit_message kind="importer.resume">\nthe server restarted\n</bit_message>',
      ),
      // The CLI's own tail entry, as CLI 2.1.310 writes it after a tagged prompt: with no
      // `lastPrompt` text (measured live, goal port P2). With no title either, the SDK has
      // nothing to call the session and reports no info at all.
      JSON.stringify({
        type: "last-prompt",
        leafUuid: "00000000-0000-4000-9000-0000000000b3",
        sessionId: SESSION,
      }),
    ].join("\n") + "\n",
  );

  test("the SDK itself reports no info for it, through the instance's worker", async () => {
    const sdk = workerHistorySdk(liveClaudeCodeSdk, { configDir });
    expect(await sdk.sessionInfo(SESSION, {})).toBeUndefined();
    // The transcript is there, and its user entries with it.
    expect(
      (await sdk.sessionMessages(SESSION, {})).filter(
        (entry) => entry.type === "user",
      ),
    ).toHaveLength(2);
  });

  test("and the instance still calls it resumable, in the folder it ran in", async () => {
    {
      const answer = await withHarness({ ...ZAI, configDir }, (harness) =>
        harness.sessionContinuation(SESSION),
      );
      expect(answer).toMatchObject({ _tag: "resumable", directory: "/tmp/ws" });
    }
  });

  test("a session whose first entry is longer than any fixed head is still resumable (goal port P2 review)", async () => {
    // The first user entry carries a pasted attachment of 600 KB, so its `cwd` sits past
    // the 256 KB head the reader once stopped at.
    const long = "00000000-0000-4000-8000-0000000000b5";
    const paste = "x".repeat(600 * 1024);
    writeFileSync(
      join(project, `${long}.jsonl`),
      [
        entry(
          "00000000-0000-4000-9000-0000000000c1",
          null,
          "user",
          `<bit_message kind="importer.opening">\nrules\n</bit_message>\n\n${paste}`,
        ).replace(SESSION, long),
        JSON.stringify({
          type: "last-prompt",
          leafUuid: "00000000-0000-4000-9000-0000000000c1",
          sessionId: long,
        }),
      ].join("\n") + "\n",
    );
    const answer = await withHarness({ ...ZAI, configDir }, (harness) =>
      harness.sessionContinuation(long),
    );
    expect(answer).toMatchObject({ _tag: "resumable", directory: "/tmp/ws" });
  });

  test("a transcript the server cannot read is unresumable, with a sentence, not a transport failure (goal port P2 review)", async () => {
    const locked = "00000000-0000-4000-8000-0000000000b6";
    const file = join(project, `${locked}.jsonl`);
    writeFileSync(file, readFileSync(join(project, `${SESSION}.jsonl`)));
    chmodSync(file, 0o000);
    try {
      const answer = await withHarness({ ...ZAI, configDir }, (harness) =>
        harness.sessionContinuation(locked),
      );
      expect(answer._tag).toBe("unresumable");
      expect(answer.detail).toContain(`session ${locked}'s transcript`);
      expect(answer.detail).toContain("EACCES");
      expect(answer.detail).toContain("cannot be carried on");
    } finally {
      chmodSync(file, 0o600);
    }
  });

  test("a session the folder holds no transcript for is still unresumable", async () => {
    try {
      const answer = await withHarness({ ...ZAI, configDir }, (harness) =>
        harness.sessionContinuation("00000000-0000-4000-8000-0000000000b4"),
      );
      expect(answer._tag).toBe("unresumable");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("a history read the caller gives up on", () => {
  // The worker reader kills its child on this signal (`claudeHistory.ts`); this checks that
  // the client hands each read the signal of the Effect that asked for it.
  const hanging = () => {
    const signals: AbortSignal[] = [];
    const { sdk: base } = scriptedSdk();
    const remember = (signal: AbortSignal | undefined) => {
      if (signal !== undefined) signals.push(signal);
      return new Promise<never>(() => {});
    };
    const sdk: ClaudeCodeSdk = {
      ...base,
      sessionInfo: (_id, { signal }) => remember(signal),
      sessionMessages: (_id, { signal }) => remember(signal),
    };
    return { sdk, signals };
  };

  test("a title read past its budget aborts the read", async () => {
    const { sdk, signals } = hanging();
    await withHarness({ ...ZAI, sdk }, (harness) =>
      harness
        .sessionTitle(newClaudeCodeSessionId())
        .pipe(Effect.timeout("50 millis"), Effect.ignore),
    );
    expect(signals.length).toBe(1);
    expect(signals[0]?.aborted).toBe(true);
  });

  test("a transcript read past its budget aborts the read", async () => {
    const { sdk, signals } = hanging();
    await withHarness({ ...ZAI, sdk }, (harness) =>
      harness
        .messages(newClaudeCodeSessionId())
        .pipe(Effect.timeout("50 millis"), Effect.ignore),
    );
    expect(signals.length).toBe(1);
    expect(signals[0]?.aborted).toBe(true);
  });
});

describe("modelOfApiUsage", () => {
  const calls = [
    { id: "msg_a", promptTokens: 1_000, model: "glm-5.3" },
    { id: "msg_b", promptTokens: 2_000, model: "glm-5.3-flash" },
  ];
  const usage = (input: number) => ({ input_tokens: input, output_tokens: 3 });

  test("a figure equal to a call's prompt side is that call's", () => {
    expect(modelOfApiUsage(calls, usage(1_000))).toBe("glm-5.3");
  });

  test("a figure matching no call is nobody's", () => {
    // A call this stream did not see: a sub-agent's, or one from before a resume.
    expect(modelOfApiUsage(calls, usage(2_042))).toBeNull();
  });

  test("a call whose figure is still 0 matches nothing", () => {
    const pending = [{ id: "msg_c", promptTokens: 0, model: "glm-5.3" }];
    expect(modelOfApiUsage(pending, usage(0))).toBeNull();
  });

  test("two calls of different models with the figure's prompt side leave it unlabelled", () => {
    const tied = [
      { id: "msg_a", promptTokens: 1_000, model: "glm-5.3" },
      { id: "msg_b", promptTokens: 1_000, model: "glm-5.3-flash" },
    ];
    expect(modelOfApiUsage(tied, usage(1_000))).toBeNull();
  });
});
