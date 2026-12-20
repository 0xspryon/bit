/**
 * Harness failures reach the error reporter tagged `source: harness` and their instance
 * (error-reporting plan Task 3); bit's own failures do not carry the tag.
 *
 * The harness is the real Claude Code driver over a scripted SDK that spawns its "CLI"
 * through the driver's own spawner, as `claudeCodeContainment.test.ts` does; the CLI is a
 * shell that exits non-zero. The driver logs that exit from the process's `exit` callback,
 * outside any Effect context, which is the path that used to log through Effect's default
 * logger alone.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { Cause, Context, Effect, Exit, Layer, Logger, Scope } from "effect";

import {
  AgentHarness,
  type HarnessNarration,
  type SessionRef,
} from "../harness/agentHarness";
import {
  claudeCodeHarness,
  signalOfExitCode,
  type ClaudeCodeSdk,
  type HarnessQuery,
} from "../harness/claudeCodeClient";
import { failedTurnLog } from "../harness/harnessFailure";
import { InstanceId } from "../harness/identity";
import { piHarness } from "../harness/piClient";
import { fakeModelsJson, startFakeModel } from "../harness/piFakeModel";
import { PROCESS_EXIT_ENTRY } from "../harness/processExit";
import { itemsOf, startRecorder } from "./recorder";
import { initErrorReporting, reportingLogger } from "./reporting";

const hasPi = spawnSync("pi", ["--version"], { stdio: "ignore" }).status === 0;

const root = mkdtempSync(join(tmpdir(), "bit-harness-tags-"));
const recorder = await startRecorder();
const reporter = await initErrorReporting({
  dsn: recorder.dsn,
  release: "bit@0.0.0-test",
  environment: "test",
  processHandlers: false,
});
if (reporter === undefined) throw new Error("reporting did not start");
const LOGGERS = Logger.layer([reportingLogger(reporter)]);

afterAll(async () => {
  await reporter.close(2_000);
  await recorder.stop();
  rmSync(root, { recursive: true, force: true });
});

/** An SDK whose query spawns `script` through the driver and then waits to be closed. */
const spawningSdk = (script: string): ClaudeCodeSdk => ({
  query: ({ prompt, options }) => {
    const spawnCli = options.spawnClaudeCodeProcess;
    if (spawnCli === undefined)
      throw new Error("the harness spawned nothing itself");
    spawnCli({
      command: "sh",
      args: ["-c", script],
      env: { PATH: process.env["PATH"] ?? "" },
      signal: new AbortController().signal,
    });
    void (async () => {
      for await (const _message of prompt) void _message;
    })();
    let wake: (() => void) | undefined;
    let closed = false;
    const query: HarnessQuery = {
      setMcpServers: async () => ({}),
      interrupt: async () => undefined,
      stopTask: async () => undefined,
      getContextUsage: async () => ({}),
      setModel: async () => undefined,
      applyFlagSettings: async () => undefined,
      close: () => {
        closed = true;
        wake?.();
      },
      [Symbol.asyncIterator]: async function* () {
        while (!closed) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        yield* [] as SDKMessage[];
      },
    };
    return query;
  },
  sessionMessages: () => Promise.resolve([]),
  sessionInfo: () => Promise.resolve(undefined),
  subagentMessages: () => Promise.resolve([]),
  listSubagents: () => Promise.resolve([]),
});

const SESSION = "77777777-0000-4000-8000-0000000000e7";

const eventsSince = async (before: number) => {
  await reporter.flush(5_000);
  return itemsOf(recorder.envelopes().slice(before), "event");
};

/**
 * Runs the Claude Code driver over a CLI that is `script`, prompts it once, then hands the
 * harness to `afterPrompt` (which may end the session) and returns the events recorded within
 * `waitMillis`, or as soon as one arrives when `waitMillis` is a deadline for the first.
 */
const runCli = async (
  script: string,
  options: {
    readonly sessionId: string;
    readonly afterPrompt?: (
      harness: AgentHarness["Service"],
      session: SessionRef,
    ) => Promise<void>;
    /** Wait the whole window, for a test that expects nothing. */
    readonly quietFor?: number;
  },
) => {
  const before = recorder.envelopes().length;
  const scope = await Effect.runPromise(Scope.make());
  try {
    const context = await Effect.runPromise(
      Layer.buildWithScope(
        claudeCodeHarness({
          sdk: spawningSdk(script),
          instanceId: "cc-test-instance" as never,
          controlTimeout: "2 seconds",
          cliStopBounds: { terminateGrace: 300, killGrace: 500, poll: 10 },
          recordDirectory: join(root, "records"),
        }),
        scope,
      ).pipe(Effect.provide(LOGGERS)),
    );
    const harness = Context.get(context, AgentHarness);
    const directory = join(root, `session-${options.sessionId}`);
    const session = await Effect.runPromise(
      Effect.tap(
        harness.createSession({
          title: "harness tags",
          model: "claude-sonnet-5",
          directory,
          sessionId: options.sessionId,
          multiTurn: true,
        }),
        () => harness.prompt(options.sessionId, "go"),
      ).pipe(Effect.provide(LOGGERS)),
    );
    await options.afterPrompt?.(harness, session);
    const deadline = Date.now() + (options.quietFor ?? 4_000);
    let events: readonly Record<string, unknown>[] = [];
    while (Date.now() < deadline) {
      events = await eventsSince(before);
      if (events.length > 0 && options.quietFor === undefined) break;
      await Bun.sleep(50);
    }
    return events;
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
};

describe("harness failures are tagged source: harness (plan Task 3)", () => {
  test("a Claude Code CLI exiting non-zero: one event, tagged source: harness and the instance id", async () => {
    const events = await runCli("sleep 0.2; exit 3", { sessionId: SESSION });
    expect(events).toHaveLength(1);
    expect(events[0]?.["tags"]).toMatchObject({
      source: "harness",
      instance: "cc-test-instance",
      sessionId: SESSION,
    });
    expect(events[0]?.["level"]).toBe("error");
    expect(JSON.stringify(events[0])).toContain("exited with code 3");
  });

  // er fix 1, M1: an OOM kill under the instance's memoryMax is a SIGKILL, and a SIGTERM
  // from outside bit is no stop bit asked for.
  for (const signal of ["SIGKILL", "SIGTERM"] as const) {
    test(`a Claude Code CLI killed by ${signal}: one event, tagged, naming the signal`, async () => {
      const sessionId = `77777777-0000-4000-8000-0000000001${signal === "SIGKILL" ? "e9" : "ea"}`;
      const events = await runCli(`sleep 0.2; kill -${signal.slice(3)} $$`, {
        sessionId,
      });
      expect(events).toHaveLength(1);
      expect(events[0]?.["tags"]).toMatchObject({
        source: "harness",
        instance: "cc-test-instance",
        sessionId,
      });
      expect(events[0]?.["level"]).toBe("error");
      expect(JSON.stringify(events[0])).toContain(`on ${signal}`);
    });
  }

  // er review 2, R2-N1: the real CLI traps SIGTERM and exits 143, so the death arrives as a
  // code, not a signal. The event names the signal the code stands for.
  test("a Claude Code CLI that catches SIGTERM and exits 143: one event, naming SIGTERM", async () => {
    const sessionId = "77777777-0000-4000-8000-0000000001ef";
    const events = await runCli(
      "trap 'exit 143' TERM; sleep 0.2; kill -TERM $$; sleep 5",
      {
        sessionId,
      },
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.["tags"]).toMatchObject({
      source: "harness",
      instance: "cc-test-instance",
      sessionId,
    });
    const text = JSON.stringify(events[0]);
    expect(text).toContain("with code 143 (SIGTERM, which it caught)");
    expect(text).toContain("killed by a signal bit did not send");
  });

  test("signalOfExitCode names 128 + n codes and nothing else", () => {
    expect(signalOfExitCode(143)).toBe("SIGTERM");
    expect(signalOfExitCode(137)).toBe("SIGKILL");
    expect(signalOfExitCode(3)).toBeUndefined();
    expect(signalOfExitCode(128)).toBeUndefined();
    expect(signalOfExitCode(null)).toBeUndefined();
  });

  // The live shape: a real CLI always leaves something behind it (its scope's watchers, a
  // tool), and bit stops that leftover as soon as the CLI is gone. That stop is bit's own,
  // but the death before it is not, and must still be reported.
  test("a Claude Code CLI killed by SIGKILL that leaves a process running: still one event", async () => {
    const sessionId = "77777777-0000-4000-8000-0000000001ee";
    const events = await runCli("sleep 30 & sleep 0.2; kill -KILL $$", {
      sessionId,
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.["tags"]).toMatchObject({
      source: "harness",
      instance: "cc-test-instance",
      sessionId,
    });
    expect(JSON.stringify(events[0])).toContain("on SIGKILL");
  });

  test("a session bit ends itself — its CLI stopped by bit's own SIGTERM — reports nothing", async () => {
    const sessionId = "77777777-0000-4000-8000-0000000001eb";
    const events = await runCli("sleep 30", {
      sessionId,
      afterPrompt: async (harness, session) => {
        await Bun.sleep(200);
        await Effect.runPromise(
          harness.endSession(session).pipe(Effect.provide(LOGGERS)),
        );
      },
      quietFor: 1_500,
    });
    expect(events).toHaveLength(0);
  });

  // er fix 1, L2: the drivers call `failedTurnLog` — removing the call fails these.
  test("Claude Code: a provider refusal the CLI writes as an `error` frame is one failed-turn event, tagged", async () => {
    const before = recorder.envelopes().length;
    const sessionId = "77777777-0000-4000-8000-0000000001ec";
    const refused = {
      type: "assistant",
      message: {
        role: "assistant",
        model: "<synthetic>",
        content: [
          { type: "text", text: "API Error: 401 token expired (er fix 1)" },
        ],
      },
      error: "authentication_failed",
      parent_tool_use_id: null,
      session_id: sessionId,
      uuid: "00000000-0000-4000-8000-00000000fffd",
    } as unknown as SDKMessage;
    const done = {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      result: "",
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      permission_denials: [],
      session_id: sessionId,
      uuid: "00000000-0000-4000-8000-00000000fffc",
    } as unknown as SDKMessage;
    const sdk: ClaudeCodeSdk = {
      query: ({ prompt }) => {
        let pulled: (() => void) | undefined;
        const promptPulled = new Promise<void>((resolve) => {
          pulled = resolve;
        });
        void (async () => {
          for await (const message of prompt) {
            void message;
            pulled?.();
          }
        })();
        return {
          setMcpServers: async () => ({}),
          interrupt: async () => undefined,
          stopTask: async () => undefined,
          getContextUsage: async () => ({}),
          setModel: async () => undefined,
          applyFlagSettings: async () => undefined,
          close: () => undefined,
          [Symbol.asyncIterator]: async function* () {
            await promptPulled;
            yield refused;
            yield done;
          },
        } satisfies HarnessQuery;
      },
      sessionMessages: () => Promise.resolve([]),
      sessionInfo: () => Promise.resolve(undefined),
      subagentMessages: () => Promise.resolve([]),
      listSubagents: () => Promise.resolve([]),
    };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* AgentHarness;
          yield* harness.createSession({
            title: "turn failure",
            model: "claude-sonnet-5",
            directory: join(root, "turn-failure"),
            sessionId,
          });
          yield* harness.prompt(sessionId, "go");
          yield* Effect.exit(harness.waitForIdle(sessionId));
        }).pipe(
          Effect.provide(
            claudeCodeHarness({
              sdk,
              instanceId: "cc-test-instance" as never,
              controlTimeout: "2 seconds",
              recordDirectory: join(root, "records-turn"),
            }),
          ),
        ),
      ).pipe(Effect.provide(LOGGERS)),
    );
    const events = await eventsSince(before);
    expect(events).toHaveLength(1);
    expect(events[0]?.["tags"]).toMatchObject({
      source: "harness",
      instance: "cc-test-instance",
      sessionId,
    });
    expect(JSON.stringify(events[0])).toContain("a harness turn failed");
    expect(JSON.stringify(events[0])).toContain("401 token expired");
  });

  test.skipIf(!hasPi)(
    "Pi: a provider refusal that ends the turn is one failed-turn event, tagged",
    async () => {
      const model = startFakeModel();
      const agentDir = join(root, "pi-agent");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, "models.json"), fakeModelsJson(model.url));
      const work = join(root, "pi-work");
      mkdirSync(work, { recursive: true });
      const before = recorder.envelopes().length;
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const harness = yield* AgentHarness;
              const sessionId = harness.newSessionId();
              const ref = yield* harness.createSession({
                permissions: { "claude-code": "full", pi: "full" },
                title: "turn failure",
                model: "fake/fake-1",
                directory: work,
                sessionId,
                multiTurn: true,
              });
              yield* harness.prompt(
                sessionId,
                `SCRIPT:${JSON.stringify([{ status: 400, error: "invalid api key (er fix 1)" }])}`,
              );
              yield* Effect.exit(harness.waitForIdle(sessionId));
              yield* harness.endSession(ref);
            }).pipe(
              Effect.provide(
                piHarness({
                  instanceId: InstanceId.make("pi-test-instance"),
                  displayName: "Pi test",
                  agentDir,
                  recordDirectory: join(root, "pi-records"),
                  stopBounds: {
                    terminateGrace: 1_000,
                    killGrace: 1_000,
                    poll: 25,
                  },
                }),
              ),
            ),
          ).pipe(Effect.provide(LOGGERS)),
        );
        const events = await eventsSince(before);
        expect(events).toHaveLength(1);
        expect(events[0]?.["tags"]).toMatchObject({
          source: "harness",
          instance: "pi-test-instance",
        });
        expect(JSON.stringify(events[0])).toContain("a harness turn failed");
        expect(JSON.stringify(events[0])).toContain("invalid api key");
      } finally {
        await model.stop();
      }
    },
    30_000,
  );

  // er fix 1, L1: a Pi that cannot list its models is reported once per run of failures.
  test.skipIf(!hasPi)(
    "Pi: a model listing that fails is reported once, tagged; again only after a success",
    async () => {
      const model = startFakeModel();
      const agentDir = join(root, "pi-unlisted");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, "models.json"), fakeModelsJson(model.url));
      const flag = join(agentDir, "broken");
      const wrapper = join(agentDir, "pi-or-not");
      writeFileSync(
        wrapper,
        `#!/bin/sh\n[ -e '${flag}' ] && exit 3\nexec pi "$@"\n`,
      );
      chmodSync(wrapper, 0o755);
      const before = recorder.envelopes().length;
      const unlisted = async () =>
        (await eventsSince(before)).filter((event) =>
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
              writeFileSync(flag, "");
              yield* ask;
              yield* ask;
              yield* ask;
              const once = yield* Effect.promise(unlisted);
              expect(once).toHaveLength(1);
              expect(once[0]?.["tags"]).toMatchObject({
                source: "harness",
                instance: "pi-unlisted",
              });
              rmSync(flag);
              yield* ask;
              writeFileSync(flag, "");
              yield* ask;
              yield* ask;
              expect(yield* Effect.promise(unlisted)).toHaveLength(2);
            }).pipe(
              Effect.provide(
                piHarness({
                  instanceId: InstanceId.make("pi-unlisted"),
                  displayName: "Pi unlisted",
                  agentDir,
                  binary: wrapper,
                  modelListReuse: "1 millis",
                  recordDirectory: join(root, "pi-unlisted-records"),
                }),
              ),
            ),
          ).pipe(Effect.provide(LOGGERS)),
        );
      } finally {
        await model.stop();
      }
    },
    60_000,
  );

  test("an error the harness narrates is reported as a failed turn; a process exit's narration is not reported twice", async () => {
    const before = recorder.envelopes().length;
    const entry = (type: string, processExit?: boolean): HarnessNarration =>
      ({
        type,
        sequence: undefined,
        at: Date.now(),
        outcome: "failed",
        detail: {
          _tag: "error",
          message: "API Error: 529 overloaded, after 10 retries",
          ...(processExit === true
            ? { processExit: { duringTurn: true } }
            : {}),
        },
      }) as HarnessNarration;
    const turn = failedTurnLog("pi-zai", "ses_pi", entry("pi.error"));
    expect(
      failedTurnLog("pi-zai", "ses_pi", entry(PROCESS_EXIT_ENTRY, true)),
    ).toBeUndefined();
    if (turn === undefined) throw new Error("not a failed turn");
    await Effect.runPromise(turn.pipe(Effect.provide(LOGGERS)));
    const events = await eventsSince(before);
    expect(events).toHaveLength(1);
    expect(events[0]?.["tags"]).toMatchObject({
      source: "harness",
      instance: "pi-zai",
    });
    expect(JSON.stringify(events[0])).toContain("after 10 retries");
  });

  test("a failure of bit's own carries no source: harness", async () => {
    const before = recorder.envelopes().length;
    await Effect.runPromise(
      Effect.logError("a triage run failed", {
        targetId: "alpha",
        cause: Cause.fail(new Error("bit's own")),
      }).pipe(Effect.provide(LOGGERS)),
    );
    const events = await eventsSince(before);
    expect(events).toHaveLength(1);
    const tags = (events[0]?.["tags"] ?? {}) as Record<string, unknown>;
    expect(tags["source"]).toBeUndefined();
    expect(tags["instance"]).toBeUndefined();
  });
});
