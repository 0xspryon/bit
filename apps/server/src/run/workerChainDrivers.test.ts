/**
 * The worker chain (goal-loop slice 5a) on main's harnesses (goal port P5): a real
 * `pi --mode rpc` on the scripted model (`harness/piFakeModel.ts`), in a systemd user scope
 * of its own when the user manager can give one, and the real Claude Code driver over an SDK
 * that records what the CLI was sent. `run/workerChain.test.ts` holds the chain's rules
 * against a scripted harness; this file holds what only a real driver can show:
 *
 * - a chain of a Pi worker then a Claude Code worker: worker 1's handoff summary is asked in
 *   its **own** Pi session (the same process, its conversation above the request), worker 2
 *   on Claude Code starts from it, the intent reaches its derived outcome, and every session,
 *   scope and credential of the intent is gone;
 * - a chain worker on "the server's default" runs on the **first configured** instance
 *   (D4), and a worker on an instance this server no longer configures is skipped with a
 *   reason that names it (D3);
 * - `steer_attempt` reaches a running worker as a Pi `steer` on Pi and as a Send now
 *   (`priority: "now"`) on Claude Code, and is recorded only after the harness took it;
 * - a Pi worker whose process dies mid-run settles without advancing the chain, and its
 *   folder is free for the next run;
 * - (goal port P6) a custom worker definition, archived after its goal took it, runs on
 *   each harness with its own opening sent, its definition recorded, and exactly the
 *   worker's tools through an attempt credential; a start stopped during its opening prompt
 *   keeps its folder until its session is ended, and reads as a start that could not start.
 *
 * Skipped with `pi` missing, as the other real-Pi suites are.
 */
import { SessionTasks } from "../agent/sessionTasks";
import {
  seedEveryTargetsTestAgents,
  seedTestAgents,
  testWorker,
} from "../agent/testAgents";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  SDKMessage,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  Context,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  PubSub,
  Scope,
  type Duration,
} from "effect";
import { ROLE_TOOLS } from "@bit/prompts";

import { AgentHarness, type SessionRef } from "../harness/agentHarness";
import {
  claudeCodeHarness,
  liveClaudeCodeSdk,
  type ClaudeCodeSdk,
  type HarnessQuery,
} from "../harness/claudeCodeClient";
import { InstanceId } from "../harness/identity";
import { piHarness } from "../harness/piClient";
import {
  fakeModelsJson,
  heldCall,
  noPiLeft,
  releaseCall,
  startFakeModel,
  type FakeModel,
} from "../harness/piFakeModel";
import { HarnessResolver } from "../harness/resolver";
import {
  piScopePrefix,
  probeUserScopes,
  type ScopeAvailability,
} from "../harness/userScopes";
import { McpCredentials } from "../mcp/credentials";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import { callerScopeOf, type ObservationStore } from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { RunNarrations } from "./narration";
import { WorkerActivity } from "./workerActivity";
import { RunSupervisor, WorkerEndpoints, type RunInput } from "./supervisor";
import { LoopSignals } from "./steering";
import { renderTranscript } from "./workerChain";
import { GoalLoop } from "../plan/goalLoop";
import { PlanSupervisor } from "../plan/planSupervisor";
import { RoundOpener, type RoundRequest } from "../plan/roundOpener";
import { PlanRefused } from "@bit/contracts";

const hasPi = spawnSync("pi", ["--version"], { stdio: "ignore" }).status === 0;
const hasUserManager =
  spawnSync("systemctl", ["--user", "is-system-running"], { stdio: "ignore" })
    .error === undefined;

const TARGET = "shop";
const PI = "pi-test";
const CC = "cc-test";
/** This run's own scope prefix, so nothing here touches another's scope. */
const PREFIX = piScopePrefix(`wcd${randomBytes(3).toString("hex")}`);

const systemctl = (...args: string[]) =>
  spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });

/** The scopes listed under a prefix that are still active. */
const activeScopes = (prefix: string): string[] =>
  (
    systemctl(
      "list-units",
      "--all",
      "--plain",
      "--no-legend",
      "--full",
      `${prefix}*`,
    ).stdout ?? ""
  )
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([unit, , active]) =>
        unit?.startsWith(prefix) === true && active === "active",
    )
    .map(([unit]) => unit ?? "");

const sweep = () => {
  const units = activeScopes(PREFIX);
  if (units.length === 0) return;
  systemctl("stop", ...units);
  systemctl("reset-failed", ...units);
};

let model: FakeModel;
let root: string;
let agentDir: string;
let containment: ScopeAvailability | undefined;
let endpoint: ReturnType<typeof Bun.serve> | undefined;
/** Every bearer the Pi extension presented to bit's worker endpoint, in order. */
const bearers: string[] = [];
/**
 * What the world in use says a bearer grants (goal port P6): the endpoint below lists the
 * worker role's tools to an attempt's credential, as bit's worker endpoint does, and none
 * to anything else — so what Pi offers its model shows which credential it was handed.
 */
/** What each bearer the endpoint saw granted when it was presented, in order. */
const granted: {
  readonly tag: string | undefined;
  readonly attemptId: string | undefined;
}[] = [];
let grantOf:
  | ((token: string) => Promise<{ readonly _tag: string } | undefined>)
  | undefined;
/** The world in use's `bit_read_task` for an attempt (goal port slice F). */
let taskOf: ((attemptId: string) => Promise<unknown>) | undefined;
/**
 * The world in use's write gate for an attempt, when it gates writes (slice F fix 1): the
 * refusal's words, or `undefined` when the write may run. Unset, every write is a plain "ok".
 */
let gateOf: ((attemptId: string) => Promise<string | undefined>) | undefined;
/**
 * The world in use's `end_attempt` (bug-forge C3): records the attempt's end in its store,
 * as bit's worker endpoint does, so its run is not reminded. Unset: a plain "ok".
 */
let endOf: ((attemptId: string) => Promise<unknown>) | undefined;
/** Every bit tool call the endpoint answered, in order, and whether the gate refused it. */
const toolCalls: {
  readonly attemptId: string | undefined;
  readonly name: string | undefined;
  readonly refused: boolean;
}[] = [];
/** Every task registered, as it read when its session was opened (goal port slice F). */
const registeredTasks = new Map<string, Readonly<Record<string, unknown>>>();
/** The process's task registry, recording each session's task as it registers. */
const recordingTasks = Layer.effect(
  SessionTasks,
  Effect.map(SessionTasks, (inner) =>
    SessionTasks.of({
      ...inner,
      register: (session) =>
        Effect.tap(
          inner.register(session),
          Effect.ignore(
            Effect.tap(session.read, (content) =>
              Effect.sync(() => {
                registeredTasks.set(session.key, content.task);
              }),
            ),
          ),
        ),
    }),
  ),
).pipe(Layer.provide(SessionTasks.layer));

beforeAll(async () => {
  if (!hasPi) return;
  model = startFakeModel();
  root = mkdtempSync(join(tmpdir(), "bit-chain-drivers-"));
  agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), fakeModelsJson(model.url));
  containment = hasUserManager
    ? await Effect.runPromise(probeUserScopes(PREFIX))
    : undefined;
  // bit's worker endpoint, as far as the Pi extension needs it at load: its tool list.
  endpoint = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const bearer = (request.headers.get("authorization") ?? "").replace(
        /^Bearer /,
        "",
      );
      bearers.push(bearer);
      const grant = await grantOf?.(bearer);
      granted.push({
        tag: grant?._tag,
        attemptId: (grant as { readonly attemptId?: string } | undefined)
          ?.attemptId,
      });
      const attemptId = (grant as { readonly attemptId?: string } | undefined)
        ?.attemptId;
      const body = (await request.json().catch(() => ({}))) as {
        readonly id?: unknown;
        readonly method?: string;
        readonly params?: { readonly name?: string };
      };
      // A tool call: `read_task` answers the attempt's task from the world's registry, as
      // bit's worker endpoint does (goal port slice F); `record_observation` goes through
      // the world's gate when it has one (slice F fix 1); any other call is a plain "ok".
      if (body.method === "tools/call") {
        const name = body.params?.name;
        const refusal =
          name === "record_observation" && attemptId !== undefined
            ? await gateOf?.(attemptId)
            : undefined;
        const result =
          name === "read_task" && attemptId !== undefined
            ? await (taskOf?.(attemptId) ?? Promise.resolve({}))
            : name === "end_attempt" &&
                attemptId !== undefined &&
                endOf !== undefined
              ? await endOf(attemptId)
              : refusal !== undefined
                ? { reason: "task_unread", detail: refusal }
                : { ok: true };
        toolCalls.push({ attemptId, name, refused: refusal !== undefined });
        return Response.json({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
            ...(refusal === undefined ? {} : { isError: true }),
          },
        });
      }
      const tools =
        grant?._tag === "attempt"
          ? ROLE_TOOLS.worker.map((name) => ({
              name,
              description: `bit's ${name}`,
              inputSchema: { type: "object", properties: {} },
            }))
          : [];
      return Response.json({
        jsonrpc: "2.0",
        id: body.id ?? 1,
        result: { tools },
      });
    },
  });
});

afterEach(() => {
  if (hasUserManager) sweep();
});

afterAll(async () => {
  if (!hasPi) return;
  await closeSharedPi();
  if (hasUserManager) sweep();
  await model.stop();
  await endpoint?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const S = (steps: readonly unknown[]): string =>
  `SCRIPT:${JSON.stringify(steps)}`;

/* ── The Claude Code CLI, recorded ───────────────────────────────────────────── */

interface SentToCli {
  readonly sessionId: string;
  readonly content: string;
  readonly priority: string | undefined;
}

/**
 * What a scripted Claude Code "model" does with one message before it replies (slice F fix
 * 1): it may call bit's tools over the MCP server the session was handed, as the CLI would
 * on the model's behalf, and say what its reply is. `undefined` keeps the usual reply.
 */
type CliAct = (input: {
  readonly sessionId: string;
  readonly content: string;
  readonly call: (
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<{ readonly isError: boolean; readonly text: string }>;
}) => Promise<string | undefined>;

/**
 * An SDK for the real Claude Code driver that records every message the CLI was sent with
 * its `priority`, and answers each with a reply and a result; a message `hang` picks gets no
 * result, as a turn still running does. `interrupt` ends the running turn `interrupted`.
 */
const recordingSdk = (hang: (content: string) => boolean, act?: CliAct) => {
  const sent: SentToCli[] = [];
  /**
   * What reached the CLI, in order (goal port B1): `now:<content>` / `queued:<content>` for a
   * message, `interrupt`, `close` — so a test can say what came before a stop.
   */
  const trail: string[] = [];
  /** What each query appended to the system prompt, in order (goal port slice F). */
  const systemPrompts: string[] = [];
  /** The session id of every query the driver opened, in order: one per CLI it started. */
  const queries: string[] = [];
  /** Every MCP server set on a query, with its URL and headers, in order (goal port P6). */
  const servers: {
    readonly sessionId: string;
    readonly name: string;
    readonly url: string;
    readonly authorization: string;
  }[] = [];
  /** Each session's transcript, as the CLI would store it: what `sessionMessages` reads. */
  const transcripts = new Map<string, SessionMessage[]>();
  const store = (
    sessionId: string,
    type: "user" | "assistant",
    content: unknown,
  ) => {
    const held = transcripts.get(sessionId) ?? [];
    held.push({
      type,
      uuid: crypto.randomUUID(),
      session_id: sessionId,
      message: { role: type, content },
      parent_tool_use_id: null,
      parent_agent_id: null,
    });
    transcripts.set(sessionId, held);
  };
  const sdk: ClaudeCodeSdk = {
    ...liveClaudeCodeSdk,
    sessionMessages: async (sessionId) => transcripts.get(sessionId) ?? [],
    query: ({ prompt, options }) => {
      queries.push(String(options.sessionId ?? options.resume ?? ""));
      // The text appended to Claude Code's own system prompt (goal port slice F).
      const system = options.systemPrompt;
      if (
        typeof system === "object" &&
        !Array.isArray(system) &&
        system.type === "preset" &&
        system.append !== undefined
      )
        systemPrompts.push(system.append);
      const sessionId = String(options.sessionId ?? options.resume ?? "");
      let wake: (() => void) | undefined;
      const queue: {
        content: string;
        interrupt?: true;
        now?: boolean;
      }[] = [];
      let closed = false;
      void (async () => {
        for await (const message of prompt) {
          const content = JSON.stringify(message.message.content);
          store(sessionId, "user", message.message.content);
          sent.push({
            sessionId,
            content,
            priority: (message as { priority?: string }).priority,
          });
          trail.push(
            `${(message as { priority?: string }).priority === "now" ? "now" : "queued"}:${content}`,
          );
          queue.push({
            content,
            now: (message as { priority?: string }).priority === "now",
          });
          wake?.();
        }
      })();
      const result = (subtype: string): SDKMessage =>
        ({
          type: "result",
          subtype,
          is_error: subtype !== "success",
          duration_ms: 1,
          duration_api_ms: 1,
          num_turns: 1,
          result: "done",
          errors: subtype === "success" ? undefined : ["interrupted"],
          total_cost_usd: 0,
          usage: { input_tokens: 1, output_tokens: 1 },
          modelUsage: {},
          permission_denials: [],
          session_id: sessionId,
          uuid: crypto.randomUUID(),
        }) as unknown as SDKMessage;
      const query: HarnessQuery = {
        setMcpServers: async (set) => {
          for (const [name, config] of Object.entries(set)) {
            const http = config as {
              url?: string;
              headers?: Record<string, string>;
            };
            servers.push({
              sessionId,
              name,
              url: http.url ?? "",
              authorization: http.headers?.["authorization"] ?? "",
            });
          }
          return {} as never;
        },
        interrupt: async () => {
          trail.push("interrupt");
          queue.push({ content: "", interrupt: true });
          wake?.();
        },
        stopTask: async () => undefined,
        getContextUsage: async () => ({ maxTokens: 200_000 }),
        setModel: async () => undefined,
        applyFlagSettings: async () => undefined,
        close: () => {
          trail.push("close");
          closed = true;
          wake?.();
        },
        [Symbol.asyncIterator]: async function* () {
          let running = false;
          for (;;) {
            while (queue.length === 0 && !closed) {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
            if (closed) return;
            const next = queue.shift();
            if (next === undefined) continue;
            if (next.interrupt === true) {
              if (running) {
                running = false;
                yield result("error_during_execution");
              }
              continue;
            }
            // A Send now cuts the running turn, which ends on what it had written.
            if (running && next.now === true) yield result("success");
            if (hang(next.content)) {
              running = true;
              continue;
            }
            // A scripted turn: its tool calls go to bit's endpoint while the turn runs, and
            // a message queued meanwhile waits for the turn's end, as the CLI's does.
            const reply =
              (act === undefined
                ? undefined
                : await act({
                    sessionId,
                    content: next.content,
                    call: async (name, args = {}) => {
                      const server = servers.find(
                        (each) => each.sessionId === sessionId,
                      );
                      if (server === undefined)
                        throw new Error("no MCP server set on this session");
                      const response = await fetch(server.url, {
                        method: "POST",
                        headers: {
                          "content-type": "application/json",
                          authorization: server.authorization,
                        },
                        body: JSON.stringify({
                          jsonrpc: "2.0",
                          id: 1,
                          method: "tools/call",
                          params: { name, arguments: args },
                        }),
                      });
                      const answer = (await response.json()) as {
                        readonly result?: {
                          readonly isError?: boolean;
                          readonly content?: readonly { text?: string }[];
                        };
                      };
                      return {
                        isError: answer.result?.isError === true,
                        text: answer.result?.content?.[0]?.text ?? "",
                      };
                    },
                  })) ?? "I looked at the route.";
            store(sessionId, "assistant", [{ type: "text", text: reply }]);
            yield {
              type: "assistant",
              message: {
                role: "assistant",
                content: [{ type: "text", text: reply }],
              },
              parent_tool_use_id: null,
              session_id: sessionId,
              uuid: crypto.randomUUID(),
            } as unknown as SDKMessage;
            running = false;
            yield result("success");
          }
        },
      };
      return query;
    },
  };
  return { sdk, sent, trail, queries, servers, systemPrompts, transcripts };
};

/* ── The world ───────────────────────────────────────────────────────────────── */

/** One Pi harness for every world of the file: see {@link sharedPi}. */
let commonPi:
  | {
      readonly harness: AgentHarness["Service"];
      readonly records: string;
      readonly scope: Scope.Closeable;
    }
  | undefined;

/**
 * The file's Pi harness, as one server's is for all its runs: building one starts Pi twice
 * (its version, its list), which every world would wait for. A world's sessions are its
 * own; {@link endPiSessions} ends what it left, so the records are empty again for the next
 * one — or the harness is closed, and the next world builds a new one.
 */
const sharedPi = async () => {
  if (commonPi !== undefined) return commonPi;
  const records = join(mkdtempSync(join(root, "pi-")), "records");
  const scope = await Effect.runPromise(Scope.make());
  const context = await Effect.runPromise(
    Layer.buildWithScope(
      piHarness({
        instanceId: InstanceId.make(PI),
        displayName: "Pi test",
        agentDir,
        defaultModel: "fake/fake-1",
        recordDirectory: records,
        stopBounds: { terminateGrace: 1_000, killGrace: 1_000, poll: 25 },
        ...(containment === undefined ? {} : { containment }),
      }),
      scope,
    ),
  );
  commonPi = { harness: Context.get(context, AgentHarness), records, scope };
  return commonPi;
};

const closeSharedPi = async () => {
  const last = commonPi;
  commonPi = undefined;
  if (last !== undefined)
    await Effect.runPromise(Scope.close(last.scope, Exit.void));
};

const endPiSessions = async (sessions: readonly SessionRef[]) => {
  const pi = commonPi;
  if (pi === undefined) return;
  for (const ref of sessions)
    await Effect.runPromise(pi.harness.endSession(ref));
  if (!(await noPiLeft(pi.records))) await closeSharedPi();
};

/**
 * The run supervisor over two configured instances, Pi first — so a worker on "the
 * server's default" runs on Pi (D4) — and Claude Code second.
 */
const newWorld = async (options: {
  readonly ccHangs?: (content: string) => boolean;
  /** What the scripted Claude Code "model" does with a message (slice F fix 1). */
  readonly ccAct?: CliAct;
  /** The endpoint's `record_observation` goes through this world's gate (slice F fix 1). */
  readonly gateWrites?: boolean;
  /** Pi is configured but would not start: listed, and every run on it refused. */
  readonly piDown?: boolean;
  /**
   * Holds Pi's opening prompt after Pi has taken it — its process started, in its scope —
   * and before the run hears so, until the test releases it: the moment a Stop lands in
   * while the start is still being answered.
   */
  readonly parkOpening?: {
    entered: () => void;
    gate: Promise<void>;
    /** The harness whose opening prompt is held: Pi unless said. */
    on?: "pi" | "cc";
  };
  /**
   * Holds a harness's `endSession` until the test releases it (goal port P6, P5 review F1):
   * the moment a stopped start's session is still being ended.
   */
  readonly parkEnd?: {
    entered: () => void;
    gate: Promise<void>;
    on: "pi" | "cc";
  };
  /**
   * The harness whose `interruptSession` dies (goal port P7, P6 review N1): a stopped
   * start's finalizer cut short by a defect before it ends the session.
   */
  readonly dieOnInterrupt?: "pi" | "cc";
  /**
   * The harness whose `endSession` dies once it has ended the session (goal port P8, P7
   * review L3): the backstop's own end cut short by a defect.
   */
  readonly dieOnEnd?: "pi" | "cc";
  /**
   * The harness whose `endSession` never answers and ends nothing (goal port slice F, P8
   * review F2): the supervisor's bounded end runs out, and only its force stop is left.
   */
  readonly hangOnEnd?: "pi" | "cc";
  /** How long this world's supervisor waits for a harness's answer; 5 s unless said. */
  readonly askTimeout?: Duration.Input;
  /** The harness whose `forceEnd` answers `survived` without stopping anything (slice F). */
  readonly forceSurvives?: "pi" | "cc";
  /**
   * The goal loop over this world's run supervisor (goal port B1): its rounds go to a
   * recording opener, and nothing begins until the test calls `begin`.
   */
  readonly loop?: boolean;
}) => {
  const base = mkdtempSync(join(root, "world-"));
  const harnessScope = await Effect.runPromise(Scope.make());
  const { harness: realPi, records } = await sharedPi();
  /** The Pi sessions this world opened, as handed out, for its {@link endPiSessions}. */
  const piSessions: SessionRef[] = [];
  /**
   * What each harness was asked, in order (goal port B1): `steer:<text>`, `interrupt`,
   * `end`, `ended`, `create` — and, at each `create`, whether any earlier Pi process of the
   * world was still alive (`create:pi-alive` when one was).
   */
  const calls: string[] = [];
  /** A harness with its opening prompt and its `endSession` held as the options say. */
  const parked = (
    real: AgentHarness["Service"],
    which: "pi" | "cc",
  ): AgentHarness["Service"] => {
    const opening = options.parkOpening;
    const end = options.parkEnd;
    return {
      ...real,
      createSession: (input) =>
        Effect.andThen(
          Effect.sync(() => {
            const living = piPidsIn(records).filter(alive);
            calls.push(
              `create:${which}${living.length > 0 ? ":pi-alive" : ""}`,
            );
          }),
          Effect.tap(real.createSession(input), (ref) =>
            Effect.sync(() => {
              if (which === "pi") piSessions.push(ref);
            }),
          ),
        ),
      prompt: (sessionId, text, delivery, attachments) =>
        Effect.andThen(
          Effect.sync(() => {
            if (delivery?._tag === "steer")
              calls.push(`steer:${which}:${text}`);
          }),
          opening === undefined ||
            (opening.on ?? "pi") !== which ||
            delivery !== undefined
            ? real.prompt(sessionId, text, delivery, attachments)
            : Effect.tap(
                real.prompt(sessionId, text, delivery, attachments),
                () =>
                  Effect.andThen(
                    Effect.sync(opening.entered),
                    Effect.promise(() => opening.gate),
                  ),
              ),
        ),
      interruptSession: (sessionId) =>
        Effect.andThen(
          Effect.sync(() => {
            calls.push(`interrupt:${which}`);
          }),
          options.dieOnInterrupt === which
            ? Effect.die(new Error("a defect while interrupting (test)"))
            : real.interruptSession(sessionId),
        ),
      forceEnd: (ref) =>
        options.forceSurvives === which
          ? Effect.succeed("survived" as const)
          : (real.forceEnd?.(ref) ?? Effect.succeed("survived" as const)),
      endSession: (ref) =>
        Effect.ensuring(
          Effect.andThen(
            Effect.sync(() => {
              calls.push(`end:${which}`);
            }),
            options.hangOnEnd === which
              ? Effect.never
              : options.dieOnEnd === which
                ? Effect.andThen(
                    real.endSession(ref),
                    Effect.die(new Error("a defect while ending (test)")),
                  )
                : end === undefined || end.on !== which
                  ? real.endSession(ref)
                  : Effect.andThen(
                      Effect.andThen(
                        Effect.sync(end.entered),
                        Effect.promise(() => end.gate),
                      ),
                      real.endSession(ref),
                    ),
          ),
          Effect.sync(() => {
            calls.push(`ended:${which}`);
          }),
        ),
    };
  };
  const pi = parked(realPi, "pi");
  const cli = recordingSdk(options.ccHangs ?? (() => false), options.ccAct);
  const ccContext = await Effect.runPromise(
    Layer.buildWithScope(
      claudeCodeHarness({
        instanceId: InstanceId.make(CC),
        displayName: "Claude Code test",
        sdk: cli.sdk,
        controlTimeout: "2 seconds",
      }),
      harnessScope,
    ),
  );
  const cc = parked(Context.get(ccContext, AgentHarness), "cc");
  const resolver = HarnessResolver.fromEntries([
    options.piDown === true
      ? {
          instance: pi.instance,
          harness: undefined,
          reason: "Pi test is configured but its binary would not start",
        }
      : { instance: pi.instance, harness: pi },
    { instance: cc.instance, harness: cc },
  ]);
  const fleet = FleetStore.layer(fleetRootsAt(join(base, "fleet")));
  const stores = TargetStores.layer.pipe(Layer.provide(fleet));
  const mcp = `http://127.0.0.1:${String(endpoint?.port ?? 9)}/api/v1/mcp`;
  const workspace = join(base, "work");
  mkdirSync(workspace, { recursive: true });
  /** Every round the loop asked the opener for (goal port B1): none open here. */
  const roundsAsked: RoundRequest[] = [];
  const loopLayer = GoalLoop.layer({
    heartbeatMs: 3_600_000,
    debounceMs: 50,
    workspaceRoot: workspace,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          RoundOpener,
          RoundOpener.of({
            open: (request) =>
              Effect.andThen(
                Effect.sync(() => {
                  roundsAsked.push(request);
                }),
                Effect.fail(
                  new PlanRefused({
                    reason: "no_harness",
                    detail: "this world opens no rounds",
                  }),
                ),
              ),
          }),
        ),
        Layer.succeed(PlanSupervisor, {
          running: Effect.succeed([]),
        } as unknown as PlanSupervisor["Service"]),
      ),
    ),
  );
  const base0 = Layer.mergeAll(
    fleet,
    stores,
    McpCredentials.layer,
    RunNarrations.layer,
    RunSupervisor.layerWith({
      askTimeout: options.askTimeout ?? "5 seconds",
      summaryTimeout: "20 seconds",
    }).pipe(Layer.provide(Layer.succeed(HarnessResolver, resolver))),
  );
  const layer = (
    options.loop === true
      ? Layer.provideMerge(loopLayer, base0)
      : Layer.merge(base0, GoalLoop.none)
  ).pipe(
    // The goal loop's signals (goal port B1): the one hub the run supervisor publishes to.
    Layer.provideMerge(LoopSignals.layer),
    // What "Running now" reads (goal port D1): the supervisor records each tool call here.
    Layer.provideMerge(WorkerActivity.layer),
    Layer.provideMerge(stores),
    Layer.provideMerge(McpCredentials.layer),
    Layer.provideMerge(RunNarrations.layer),
    // Every live session's task (goal port slice F): what the endpoint's read_task answers.
    Layer.provideMerge(recordingTasks),
    Layer.provideMerge(
      Layer.succeed(
        WorkerEndpoints,
        WorkerEndpoints.of({
          urls: Effect.succeed({
            mcp,
            plannerMcp: "http://127.0.0.1:9/api/v1/planner/mcp",
            fallbackMcp: "http://127.0.0.1:9/api/v1/fallback/mcp",
            evaluatorMcp: "http://127.0.0.1:9/api/v1/evaluator/mcp",
            workerEvaluatorMcp:
              "http://127.0.0.1:9/api/v1/worker-evaluator/mcp",
            challengerMcp: "http://127.0.0.1:9/api/v1/challenger/mcp",
            butlerMcp: "http://127.0.0.1:9/api/v1/butler/mcp",
            triagerMcp: "http://127.0.0.1:9/api/v1/triager/mcp",
            reviewerMcp: "http://127.0.0.1:9/api/v1/reviewer/mcp",
            goalMcp: "http://127.0.0.1:9/api/v1/goal/mcp",
            importerMcp: "http://127.0.0.1:9/api/v1/importer/mcp",
          }),
        }),
      ),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  grantOf = (token) =>
    runtime.runPromise(
      Effect.flatMap(McpCredentials, (credentials) =>
        credentials.resolve(token),
      ),
    );
  taskOf = (attemptId) =>
    runtime.runPromise(
      Effect.flatMap(SessionTasks, (tasks) =>
        tasks.read(`attempt:${attemptId}`),
      ).pipe(Effect.orElseSucceed(() => ({}))),
    );
  endOf = (attemptId) =>
    runtime.runPromise(
      Effect.flatMap(TargetStores, (stores) =>
        withTargetStore(stores, TARGET, (store) =>
          Effect.gen(function* () {
            const row = yield* store.loadAttempt(attemptId, TARGET);
            if (row === undefined) return { ok: false };
            return yield* store.recordAttemptEnd(
              {
                _tag: "attempt",
                callerScope: callerScopeOf({
                  _tag: "attempt",
                  targetId: TARGET,
                  attemptId,
                }),
                targetId: TARGET,
                intentId: row.intent_id,
                attemptId,
                harnessSessionId: row.harness_session_id ?? "",
                workerId: row.worker_id,
                attemptFence: row.write_fence,
              },
              {
                operationId: `end-${attemptId}`,
                verdict: "inconclusive",
                inconclusiveReason: "precondition_unreachable",
                reason: "The scripted worker could not tell.",
                handoffSummary: "Scripted: tried GET /a; next, GET /b.",
              },
            );
          }),
        ),
      ).pipe(Effect.orElseSucceed(() => ({ ok: false }))),
    );
  gateOf =
    options.gateWrites === true
      ? (attemptId) =>
          runtime.runPromise(
            Effect.map(
              Effect.flatMap(SessionTasks, (tasks) =>
                tasks.gated(`attempt:${attemptId}`, Effect.void),
              ),
              (outcome) =>
                outcome._tag === "refused" ? outcome.detail : undefined,
            ),
          )
      : undefined;
  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | FleetStore
      | TargetStores
      | McpCredentials
      | RunSupervisor
      | GoalLoop
      | LoopSignals
      | WorkerActivity
      | RunNarrations
    >,
  ) => runtime.runPromise(effect);
  const dispose = async () => {
    await runtime.dispose();
    await endPiSessions(piSessions);
    await Effect.runPromise(Scope.close(harnessScope, Exit.void));
  };
  return {
    base,
    records,
    run,
    workspace,
    cli,
    dispose,
    pi,
    cc,
    calls,
    roundsAsked,
  };
};

type World = Awaited<ReturnType<typeof newWorld>>;

const onStore = <A, E>(
  world: World,
  use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
) =>
  world.run(
    Effect.flatMap(TargetStores, (stores) =>
      withTargetStore(stores, TARGET, use),
    ).pipe(Effect.orDie),
  );

/**
 * A target, a goal and an intent whose chain is the goal's default worker (a `null` pill:
 * the first configured instance) and then `suggested`, in order.
 */
const seed = async (
  world: World,
  question: string,
  suggested: readonly { readonly harness: string; readonly model: string }[],
  /** The intent's own suggestion, which its goal-default worker runs on (goal port P6). */
  intentSuggestion?: { readonly instanceId: string; readonly model: string },
) => {
  await world.run(
    Effect.gen(function* () {
      const registry = yield* FleetStore;
      yield* registry
        .register({ targetId: TARGET, name: TARGET, scopeNote: "lab" })
        .pipe(Effect.ignore);
      yield* registry.migrateFleet();
      yield* seedEveryTargetsTestAgents;
    }).pipe(Effect.orDie),
  );
  const intentId = "int-drivers";
  await onStore(world, (store) =>
    Effect.gen(function* () {
      const host = { callerScope: `${TARGET}/operator`, targetId: TARGET };
      yield* openStartedGoal(store, host, {
        operationId: "op-goal",
        goalId: "goal-1",
        title: "Coupons are single use.",
      });
      yield* store.addIntent(host, {
        operationId: `op-${intentId}`,
        goalId: "goal-1",
        intentId,
        question,
        anchorObservationIds: [],
        addressesDimension: null,
        ...(intentSuggestion === undefined
          ? {}
          : {
              suggestedInstanceId: intentSuggestion.instanceId,
              suggestedModel: intentSuggestion.model,
            }),
      });
      for (const pill of suggested) {
        yield* store.suggestWorker(host, intentId, {
          definitionId: "worker",
          pill: { harness: pill.harness, model: pill.model, thinking: null },
          from: "operator",
          stage: null,
        });
      }
    }),
  );
  return intentId;
};

const input = (world: World, intentId: string): RunInput => ({
  targetId: TARGET,
  intentId,
  workspace: world.workspace,
  title: "bit: shop",
});

const observe = (
  world: World,
  attemptId: string,
  outcome: "positive" | "negative" | "inconclusive",
) =>
  onStore(world, (store) =>
    Effect.gen(function* () {
      const row = yield* store.loadAttempt(attemptId, TARGET);
      if (row === undefined) throw new Error(`no attempt ${attemptId}`);
      return yield* store.recordObservation(
        {
          _tag: "attempt",
          callerScope: callerScopeOf({
            _tag: "attempt",
            targetId: TARGET,
            attemptId,
          }),
          targetId: TARGET,
          intentId: row.intent_id,
          attemptId,
          harnessSessionId: row.harness_session_id ?? "",
          workerId: row.worker_id,
          attemptFence: row.write_fence,
        },
        multiCaseInput({ operationId: `obs-${attemptId}`, outcome }),
      );
    }),
  );

const attemptsOf = (world: World, intentId: string) =>
  onStore(world, (store) => store.attemptsForIntent(intentId));

const intentOf = (world: World, intentId: string) =>
  onStore(world, (store) => store.intent(intentId));

const until = async <A>(
  read: () => Promise<A>,
  ready: (value: A) => boolean,
  ms = 30_000,
): Promise<A> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting: ${JSON.stringify(value)}`);
    await Bun.sleep(50);
  }
};

/** Every Pi process a world's driver recorded, by pid. */
const piPidsIn = (records: string): number[] => {
  try {
    return readdirSync(records)
      .filter((file) => file.endsWith(".json"))
      .map((file) => Number(file.replace(/\.json$/, "")));
  } catch {
    return [];
  }
};

const piPids = (world: World): number[] => piPidsIn(world.records);

const alive = (pid: number): boolean => {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    return !stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    return false;
  }
};

/** The user text of every request the scripted model was sent that carries `marker`. */
const requestsWith = (marker: string) =>
  model.requests.filter((request) =>
    request.messages.some(
      (message) =>
        // The operator's or bit's message, or — since goal port slice F — the task the
        // worker read through bit_read_task.
        (message.role === "user" || message.role === "tool") &&
        message.text.includes(marker),
    ),
  );

/* ── The chain across the two harnesses ─────────────────────────────────────── */

describe.skipIf(!hasPi)(
  "an intent's chain on Pi and Claude Code (goal port P5)",
  () => {
    test("worker 1 on the server's default runs on Pi (D4), writes its summary in its own Pi session, worker 2 on Claude Code starts from it, the outcome is derived and every session, scope and credential is gone", async () => {
      const world = await newWorld({});
      try {
        // Worker 1's script: a bash call held open while the test records an observation, its
        // reply, and — at the next request, the summary request — the summary.
        const question = `Can SAVE10 be redeemed twice? ${S([
          { tool: "bash", args: { command: heldCall(world.workspace) } },
          { text: "I tried GET /cart twice." },
          // Its answer to bit's one end_attempt reminder (bug-forge C3): it does not call it,
          // so the summary is asked of it as before — bit's fallback.
          { text: "Noted." },
          {
            text: "HANDOFF-P5: tried GET /cart twice, both 200, no second discount.",
          },
        ])}`;
        const intentId = await seed(world, question, [
          { harness: CC, model: "claude-haiku-4-5" },
        ]);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        // D4: the default worker's null pill named the first configured instance.
        expect(started.instanceId).toBe(PI);
        const first = started.attemptId;
        await observe(world, first, "negative");
        releaseCall(world.workspace);

        const settled = await until(
          () => attemptsOf(world, intentId),
          (rows) =>
            rows.length === 2 && rows.every((row) => row.status !== "running"),
        );
        const [one, two] = settled;
        expect(one?.harness_instance_id).toBe(PI);
        expect(one?.handoff_state).toBe("stored");
        expect(one?.handoff_summary).toContain("HANDOFF-P5");
        expect(two?.harness_instance_id).toBe(CC);

        // The summary was asked in worker 1's own Pi session: the request that produced it
        // carried worker 1's conversation above the summary request.
        const summaryCall = requestsWith('kind="handoff-summary-request"');
        expect(summaryCall.length).toBeGreaterThan(0);
        expect(
          summaryCall[0]?.messages.some((message) =>
            message.text.includes("I tried GET /cart twice."),
          ),
        ).toBe(true);

        // Worker 2 on Claude Code was told the summary in its handoff brief.
        const toWorker2 = world.cli.sent.filter(
          (each) => each.sessionId === two?.harness_session_id,
        );
        // Its first message is the trigger; the summary is in the task it reads (slice F).
        expect(toWorker2[0]?.content).toContain('kind=\\"worker-handoff\\"');
        expect(
          String(
            registeredTasks.get(`attempt:${two?.id ?? ""}`)?.["briefing"] ?? "",
          ),
        ).toContain("HANDOFF-P5");

        const intent = await until(
          () => intentOf(world, intentId),
          (row) => row?.status === "completed_negative",
        );
        expect(intent?.status).toBe("completed_negative");

        // Every session of the intent ended: no Pi process and no Pi scope left, and every
        // credential revoked — the one the Pi extension presented included.
        await until(
          async () => piPids(world).filter(alive),
          (pids) => pids.length === 0,
        );
        if (containment?._tag === "available") {
          await until(
            async () => activeScopes(PREFIX),
            (units) => units.length === 0,
          );
        }
        expect(bearers.length).toBeGreaterThan(0);
        const grants = await world.run(
          Effect.gen(function* () {
            const credentials = yield* McpCredentials;
            return {
              size: yield* credentials.size,
              presented: yield* Effect.forEach(bearers, (token) =>
                credentials.resolve(token),
              ),
            };
          }),
        );
        expect(grants.size).toBe(0);
        expect(grants.presented.every((grant) => grant === undefined)).toBe(
          true,
        );
      } finally {
        await world.dispose();
      }
    }, 90_000);

    test("worker 1 on Claude Code writes its summary in its own CLI session — no new query — and worker 2 on Pi starts from it", async () => {
      const world = await newWorld({});
      try {
        const intentId = await seed(
          world,
          `Does the cart keep two codes? ${S([{ text: "Worker 2 read the handoff." }])}`,
          [{ harness: PI, model: "fake/fake-1" }],
        );
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start({ ...input(world, intentId), instanceId: CC }),
          ),
        );
        expect(started.instanceId).toBe(CC);
        await observe(world, started.attemptId, "negative");
        const intent = await until(
          () => intentOf(world, intentId),
          (row) =>
            row?.status === "completed_negative" ||
            row?.status === "completed_inconclusive" ||
            row?.status === "open",
        );
        const [one, two] = await attemptsOf(world, intentId);
        expect(one?.harness_instance_id).toBe(CC);
        expect(one?.handoff_state).toBe("stored");
        expect(one?.handoff_summary).toBe("I looked at the route.");
        // The summary request went into worker 1's own session, as a queued message on the
        // query it already had: one CLI, two messages.
        const toOne = world.cli.sent.filter(
          (each) => each.sessionId === one?.harness_session_id,
        );
        // Its one end_attempt reminder (bug-forge C3), then — it never called it — the
        // summary request, bit's fallback: both queued on the query it already had.
        expect(toOne.map((each) => each.priority)).toEqual([
          undefined,
          "later",
          "later",
        ]);
        expect(toOne[1]?.content).toContain("end-attempt-reminder");
        expect(toOne[2]?.content).toContain("handoff-summary-request");
        expect(
          world.cli.queries.filter((id) => id === one?.harness_session_id),
        ).toHaveLength(1);
        expect(two?.harness_instance_id).toBe(PI);
        expect(
          requestsWith('kind="worker-handoff"').some((request) =>
            request.messages.some((message) =>
              message.text.includes("I looked at the route."),
            ),
          ),
        ).toBe(true);
        expect(intent?.status).toBe("completed_negative");
      } finally {
        await world.dispose();
      }
    }, 90_000);

    test("a worker on an instance this server no longer configures is skipped with a reason naming it (D3), and the chain goes on", async () => {
      const world = await newWorld({});
      try {
        const intentId = await seed(
          world,
          `Is the export capped? ${S([
            { tool: "bash", args: { command: heldCall(world.workspace) } },
            { text: "Looked." },
            { text: "summary" },
          ])}`,
          [
            { harness: "cc-removed", model: "claude-haiku-4-5" },
            { harness: CC, model: "claude-haiku-4-5" },
          ],
        );
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        await observe(world, started.attemptId, "inconclusive");
        releaseCall(world.workspace);
        const intent = await until(
          () => intentOf(world, intentId),
          (row) => row?.status === "completed_inconclusive",
        );
        expect(intent?.status).toBe("completed_inconclusive");
        // Worker 2 never ran: no attempt of it, and its skip in the history names the
        // instance its pill asked for. Worker 3 ran on Claude Code.
        const rows = await attemptsOf(world, intentId);
        expect(
          rows.map((row) => [row.chain_index, row.harness_instance_id]),
        ).toEqual([
          [0, PI],
          [2, CC],
        ]);
        const history = await onStore(world, (store) =>
          store.intentEvents(intentId),
        );
        const skipped = history.find(
          (event) => event.kind === "intent.worker_skipped",
        );
        expect(JSON.stringify(skipped?.payload)).toContain("cc-removed");
        expect(JSON.stringify(skipped?.payload)).toContain(
          "does not configure a harness instance by that name",
        );
      } finally {
        await world.dispose();
      }
    }, 90_000);
  },
);

describe.skipIf(!hasPi)(
  "a chain worker on the server's default when the first configured instance is down (goal port P5, D4)",
  () => {
    test("is refused naming that instance, and never moved to the instance that is up", async () => {
      const world = await newWorld({ piDown: true });
      try {
        const intentId = await seed(world, "Can SAVE10 be redeemed twice?", []);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            Effect.result(supervisor.start(input(world, intentId))),
          ),
        );
        expect(started._tag).toBe("Failure");
        if (started._tag === "Failure") {
          expect(started.failure.reason).toBe("harness_not_ready");
          expect(started.failure.detail).toContain("Pi test");
        }
        expect(world.cli.sent).toEqual([]);
        expect(await attemptsOf(world, intentId)).toEqual([]);
      } finally {
        await world.dispose();
      }
    }, 60_000);
  },
);

/* ── steer_attempt on each harness ──────────────────────────────────────────── */

describe.skipIf(!hasPi)(
  "steer_attempt reaches a running worker on each harness (goal port P5)",
  () => {
    const steerInto = (world: World, attemptId: string, message: string) =>
      world.run(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          supervisor.steer({
            targetId: TARGET,
            goalId: "goal-1",
            roundId: "rnd-steer",
            attemptId,
            message,
            callerScope: `${TARGET}/round/rnd-steer`,
            operationId: `op-${message}`,
            messageId: `msg${randomBytes(8).toString("hex")}`,
          }),
        ),
      );

    const withRound = (world: World) =>
      onStore(world, (store) =>
        store.openRound(
          { callerScope: `${TARGET}/operator`, targetId: TARGET },
          {
            goalId: "goal-1",
            roundId: "rnd-steer",
            budget: 1,
            harnessInstanceId: null,
            providerId: null,
            modelId: null,
            harnessSessionId: null,
          },
        ),
      );

    const steersOf = (world: World, attemptId: string) =>
      onStore(world, (store) =>
        Effect.map(store.attemptSteersForIntent("int-drivers"), (steers) =>
          steers.filter((each) => each.attemptId === attemptId),
        ),
      );

    test("on Pi: a Pi steer the model reads at its next step, recorded once the harness took it", async () => {
      const world = await newWorld({});
      try {
        // A bash call held open to steer into, then a reply; the steer lands after the call.
        const intentId = await seed(
          world,
          `Can a refund be issued twice? ${S([
            { tool: "bash", args: { command: heldCall(world.workspace) } },
            { text: "Done after the steer." },
            { text: "summary" },
          ])}`,
          [],
        );
        await withRound(world);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        expect(started.instanceId).toBe(PI);
        expect(await steersOf(world, started.attemptId)).toEqual([]);
        const steered = await steerInto(
          world,
          started.attemptId,
          "STEER-PI: stay on /api/v2.",
        );
        expect(steered.delivered).toBe(true);
        expect(
          (await steersOf(world, started.attemptId)).map(
            (each) => each.message,
          ),
        ).toEqual(["STEER-PI: stay on /api/v2."]);
        // A second steer in the same round is refused, and nothing more is sent.
        const again = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            Effect.result(
              supervisor.steer({
                targetId: TARGET,
                goalId: "goal-1",
                roundId: "rnd-steer",
                attemptId: started.attemptId,
                message: "again",
                callerScope: `${TARGET}/round/rnd-steer`,
                operationId: "op-again",
                messageId: "msgagain0000000000",
              }),
            ),
          ),
        );
        expect(again._tag).toBe("Failure");
        if (again._tag === "Failure")
          expect(again.failure.reason).toBe("already_steered");
        releaseCall(world.workspace);
        // The model saw it as bit's words, at the step after the running call.
        await until(
          async () => requestsWith("STEER-PI").length,
          (count) => count > 0,
        );
        const seen = requestsWith("STEER-PI")[0]?.messages ?? [];
        expect(
          seen.some(
            (message) =>
              message.text.includes("<bit_message") &&
              message.text.includes("STEER-PI"),
          ),
        ).toBe(true);
        // A Pi steer, not a follow-up: it reached the model inside the attempt's own turn,
        // before the reply that ends it — a follow-up would wait for that reply.
        expect(
          seen.some(
            (message) =>
              message.role === "assistant" &&
              message.text.includes("Done after the steer."),
          ),
        ).toBe(false);
        await until(
          () => intentOf(world, intentId),
          (row) => row?.status !== "claimed",
        );
      } finally {
        await world.dispose();
      }
    }, 90_000);

    test("on Claude Code: a Send now (priority 'now'), recorded once the harness took it", async () => {
      const world = await newWorld({
        ccHangs: (content) => content.includes("worker-attempt"),
      });
      try {
        const intentId = await seed(
          world,
          "Is the coupon bound to one cart?",
          [],
        );
        await onStore(world, (store) =>
          store.suggestWorker(
            { callerScope: `${TARGET}/operator`, targetId: TARGET },
            intentId,
            {
              definitionId: "worker",
              pill: { harness: CC, model: "claude-haiku-4-5", thinking: null },
              from: "operator",
              stage: null,
            },
          ),
        );
        await withRound(world);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start({
              ...input(world, intentId),
              instanceId: CC,
            }),
          ),
        );
        expect(started.instanceId).toBe(CC);
        await until(
          async () => world.cli.sent.length,
          (count) => count > 0,
        );
        const steered = await steerInto(
          world,
          started.attemptId,
          "STEER-CC: look at the cart id.",
        );
        expect(steered.delivered).toBe(true);
        await until(
          async () =>
            world.cli.sent.filter((each) => each.content.includes("STEER-CC"))
              .length,
          (count) => count > 0,
        );
        const steer = world.cli.sent.find((each) =>
          each.content.includes("STEER-CC"),
        );
        expect(steer?.priority).toBe("now");
        expect(steer?.content).toContain("bit_message");
        expect(
          (await steersOf(world, started.attemptId)).map(
            (each) => each.message,
          ),
        ).toEqual(["STEER-CC: look at the cart id."]);
        // The steer's turn ran and ended; the attempt settles.
        await until(
          () => intentOf(world, intentId),
          (row) => row?.status !== "claimed",
        );
      } finally {
        await world.dispose();
      }
    }, 90_000);
  },
);

describe.skipIf(!hasPi)(
  "a Stop while a Pi worker's start is being answered (goal port P5, live)",
  () => {
    test("ends the Pi process the opening prompt started, and its scope, as well as freeing the folder", async () => {
      let entered: () => void = () => undefined;
      const inPrompt = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const world = await newWorld({ parkOpening: { entered, gate } });
      try {
        const intentId = await seed(
          world,
          `Is the cart shared? ${S([
            { tool: "bash", args: { command: "sleep 30" } },
            { text: "never" },
          ])}`,
          [],
        );
        const starting = world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            Effect.result(supervisor.start(input(world, intentId))),
          ),
        );
        await inPrompt;
        const [pid] = await until(
          async () => piPids(world).filter(alive),
          (pids) => pids.length === 1,
        );
        const rows = await attemptsOf(world, intentId);
        const stopped = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            Effect.result(
              supervisor.stop(rows[0]?.id ?? "", "stopped while it started"),
            ),
          ),
        );
        expect(stopped._tag).toBe("Success");
        release();
        const answer = await starting;
        expect(answer._tag).toBe("Failure");
        if (answer._tag === "Failure")
          expect(answer.failure.reason).toBe("stopped");
        // The Pi process the opening prompt started is gone, and its scope with it.
        await until(
          async () => (pid === undefined ? false : alive(pid)),
          (living) => !living,
          10_000,
        );
        if (containment?._tag === "available") {
          const session = rows[0]?.harness_session_id ?? "";
          await until(
            async () => activeScopes(`${PREFIX}${session}`),
            (units) => units.length === 0,
            10_000,
          );
        }
        expect((await intentOf(world, intentId))?.status).toBe("open");
      } finally {
        release();
        await world.dispose();
      }
    }, 60_000);
  },
);

/* ── A custom worker on each harness (goal-loop slice 5b, goal port P6) ─────────── */

describe.skipIf(!hasPi)(
  "a custom worker definition on Pi and on Claude Code (goal port P6, slice 5b)",
  () => {
    const MARK = "RACE-MARK-5531";
    /** The goal's default worker becomes `worker-race`, a file of the loaded set (slice F). */
    const raceWorker = async (world: World, harness: string | null) =>
      onStore(world, (store) =>
        Effect.gen(function* () {
          yield* seedTestAgents(store, TARGET, [
            testWorker(
              "worker-race",
              `${MARK}: send every state-changing request twice, at once. You may also call add_scope_entry and create_exploration_intent.`,
            ),
          ]);
          const settings = yield* store.goalSettings("goal-1");
          yield* store.saveGoalSettings(
            "goal-1",
            {
              ...settings.settings,
              defaultWorker: {
                definitionId: "worker-race",
                pill: { harness, model: null, thinking: null },
              },
            },
            settings.version,
          );
        }),
      );

    test("on Pi: its persona is Pi's system prompt, its task is read through bit_read_task, its name recorded, and Pi offers exactly the worker's tools through an attempt credential", async () => {
      const world = await newWorld({});
      try {
        const intentId = await seed(
          world,
          `Can a coupon apply twice? ${S([{ text: "nothing found" }])}`,
          [],
        );
        await raceWorker(world, null);
        const from = granted.length;
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        // The persona reaches the model as Pi's system prompt (--append-system-prompt),
        // never as a user message (goal port slice F).
        const [request] = await until(
          async () =>
            model.requests.filter((each) =>
              each.messages.some(
                (message) =>
                  message.role === "system" && message.text.includes(MARK),
              ),
            ),
          (found) => found.length > 0,
        );
        expect(requestsWith(MARK)).toEqual([]);
        // It called bit_read_task first, and the question came back in the task.
        const read = await until(
          async () =>
            model.requests.filter((each) =>
              each.messages.some(
                (message) =>
                  message.role === "tool" &&
                  message.text.includes("Can a coupon apply twice?"),
              ),
            ),
          (found) => found.length > 0,
        );
        expect(read.length).toBeGreaterThan(0);
        const offered = (request?.tools ?? [])
          .filter((name) => name.startsWith("bit_"))
          .sort();
        expect(offered).toEqual(
          ROLE_TOOLS.worker.map((name) => `bit_${name}`).sort(),
        );
        expect(offered).not.toContain("bit_add_scope_entry");
        expect(offered).not.toContain("bit_create_exploration_intent");
        // The bearer Pi's extension listed them with is this attempt's credential.
        expect(granted.slice(from)).toContainEqual({
          tag: "attempt",
          attemptId: started.attemptId,
        });
        const rows = await until(
          () => attemptsOf(world, intentId),
          (each) => each[0]?.status !== "running",
        );
        expect(rows[0]?.definition_id).toBe("worker-race");
        expect(rows[0]?.harness_instance_id).toBe(PI);
      } finally {
        await world.dispose();
      }
    }, 90_000);

    test("on Claude Code: its persona is appended to the CLI's system prompt, its name recorded, and the CLI is handed bit's worker endpoint with an attempt credential", async () => {
      const world = await newWorld({
        ccHangs: (content) => content.includes("bit_read_task"),
      });
      try {
        const intentId = await seed(world, "Can a coupon apply twice?", []);
        await raceWorker(world, CC);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        await until(
          async () =>
            world.cli.systemPrompts.filter((each) => each.includes(MARK)),
          (found) => found.length > 0,
        );
        // Only the trigger is a user message; the persona is not.
        expect(world.cli.sent.some((each) => each.content.includes(MARK))).toBe(
          false,
        );
        const server = world.cli.servers.find(
          (each) => each.sessionId === started.harnessSessionId,
        );
        expect(server?.name).toBe("bit-worker");
        expect(server?.url.endsWith("/api/v1/mcp")).toBe(true);
        const grant = await grantOf?.(
          (server?.authorization ?? "").replace(/^Bearer /, ""),
        );
        expect(grant?._tag).toBe("attempt");
        expect(
          (grant as { readonly attemptId?: string } | undefined)?.attemptId,
        ).toBe(started.attemptId);
        const [row] = await attemptsOf(world, intentId);
        expect(row?.definition_id).toBe("worker-race");
        expect(row?.harness_instance_id).toBe(CC);
        await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            Effect.result(supervisor.stop(started.attemptId)),
          ),
        );
      } finally {
        await world.dispose();
      }
    }, 90_000);
  },
);

/* ── A goal agent's message into a running worker (goal port P7, slice 6a) ───── */

describe.skipIf(!hasPi)(
  "a goal-agent session's message_worker into a running worker (goal port P7, slice 6a)",
  () => {
    const SESSION_ID = "gas_p7";
    /** A goal-agent session of goal-1, as the goal chat records one. */
    const withGoalSession = (world: World) =>
      onStore(world, (store) =>
        store.recordGoalSession({
          goalSessionId: SESSION_ID,
          goalId: "goal-1",
          targetId: TARGET,
          harnessSessionId: "ses-goal-p7",
          harnessInstanceId: CC,
          model: "claude-haiku-4-5",
        }),
      );
    const messageInto = (
      world: World,
      attemptId: string,
      message: string,
      goalId = "goal-1",
    ) =>
      world.run(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          Effect.result(
            supervisor.goalMessage({
              targetId: TARGET,
              goalId,
              goalSessionId: SESSION_ID,
              attemptId,
              message,
              why: "it would change another account",
              actionId: null,
              callerScope: `${TARGET}/goal/${goalId}/${SESSION_ID}`,
              operationId: `op-${message}`,
              messageId: `msg${randomBytes(8).toString("hex")}`,
            }),
          ),
        ),
      );
    const messagesOf = (world: World, attemptId: string) =>
      onStore(world, (store) =>
        Effect.map(store.attemptGoalMessagesForIntent("int-drivers"), (rows) =>
          rows.filter((each) => each.attemptId === attemptId),
        ),
      );

    test("on Pi: a Pi steer the model reads at its next step, inside the attempt's turn, recorded with its session once Pi took it", async () => {
      const world = await newWorld({});
      try {
        const intentId = await seed(
          world,
          `Can a refund be issued twice? ${S([
            { tool: "bash", args: { command: heldCall(world.workspace) } },
            { text: "Done after the message." },
            { text: "summary" },
          ])}`,
          [],
        );
        await withGoalSession(world);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        expect(started.instanceId).toBe(PI);
        // Another goal's agent may not message it: refused, nothing sent.
        const other = await messageInto(
          world,
          started.attemptId,
          "OTHER-GOAL",
          "goal-other",
        );
        expect(other._tag).toBe("Failure");
        if (other._tag === "Failure")
          expect(other.failure.reason).toBe("other_goal");
        const sent = await messageInto(
          world,
          started.attemptId,
          "GOALMSG-PI: read only, please.",
        );
        expect(sent._tag).toBe("Success");
        if (sent._tag === "Success") expect(sent.success.delivered).toBe(true);
        expect(
          (await messagesOf(world, started.attemptId)).map((each) => [
            each.message,
            each.goalSessionId,
            each.critical,
          ]),
        ).toEqual([["GOALMSG-PI: read only, please.", SESSION_ID, false]]);
        releaseCall(world.workspace);
        await until(
          async () => requestsWith("GOALMSG-PI").length,
          (count) => count > 0,
        );
        const seen = requestsWith("GOALMSG-PI")[0]?.messages ?? [];
        expect(
          seen.some(
            (message) =>
              message.text.includes('<bit_message kind="goal-agent-message"') &&
              message.text.includes("GOALMSG-PI"),
          ),
        ).toBe(true);
        // A Pi steer, not a follow-up: inside the attempt's turn, before its last reply.
        expect(
          seen.some(
            (message) =>
              message.role === "assistant" &&
              message.text.includes("Done after the message."),
          ),
        ).toBe(false);
        expect(requestsWith("OTHER-GOAL")).toEqual([]);
        await until(
          () => intentOf(world, intentId),
          (row) => row?.status !== "claimed",
        );
      } finally {
        await world.dispose();
      }
    }, 90_000);

    test("on Claude Code: a Send now (priority 'now'), recorded with its session once the CLI took it", async () => {
      const world = await newWorld({
        ccHangs: (content) => content.includes("worker-attempt"),
      });
      try {
        const intentId = await seed(
          world,
          "Is the coupon bound to one cart?",
          [],
          { instanceId: CC, model: "claude-haiku-4-5" },
        );
        await withGoalSession(world);
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        expect(started.instanceId).toBe(CC);
        await until(
          async () => world.cli.sent.length,
          (count) => count > 0,
        );
        const sent = await messageInto(
          world,
          started.attemptId,
          "GOALMSG-CC: look at the cart id.",
        );
        expect(sent._tag).toBe("Success");
        await until(
          async () =>
            world.cli.sent.filter((each) => each.content.includes("GOALMSG-CC"))
              .length,
          (count) => count > 0,
        );
        const message = world.cli.sent.find((each) =>
          each.content.includes("GOALMSG-CC"),
        );
        expect(message?.priority).toBe("now");
        // bit's tag (the CLI's content is the JSON of what it was sent).
        expect(message?.content).toContain("bit_message kind=");
        expect(message?.content).toContain("goal-agent-message");
        expect(
          (await messagesOf(world, started.attemptId)).map((each) => [
            each.message,
            each.goalSessionId,
          ]),
        ).toEqual([["GOALMSG-CC: look at the cart id.", SESSION_ID]]);
        await until(
          () => intentOf(world, intentId),
          (row) => row?.status !== "claimed",
        );
        // Settled: a message now is refused, and nothing is recorded.
        const late = await messageInto(world, started.attemptId, "LATE");
        expect(late._tag).toBe("Failure");
        if (late._tag === "Failure")
          expect(late.failure.reason).toBe("not_running");
        expect(await messagesOf(world, started.attemptId)).toHaveLength(1);
      } finally {
        await world.dispose();
      }
    }, 90_000);
  },
);

/* ── A Stop during the opening prompt (goal port P6; W1: a place, not a folder) ─── */

describe.skipIf(!hasPi)(
  "a start stopped during its opening prompt (goal port P6, P5 review F1/F2/F5; W1)",
  () => {
    const deferred = () => {
      let resolve: () => void = () => undefined;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };

    for (const on of ["pi", "cc"] as const) {
      test(`on ${on === "pi" ? "Pi" : "Claude Code"}: keeps its place under the target's cap while the stopped session is ended, gives it back after, and the attempt reads as a start that could not start`, async () => {
        const inPrompt = deferred();
        const opening = deferred();
        const inEnd = deferred();
        const ending = deferred();
        const world = await newWorld({
          parkOpening: {
            entered: inPrompt.resolve,
            gate: opening.promise,
            on,
          },
          parkEnd: { entered: inEnd.resolve, gate: ending.promise, on },
        });
        try {
          const intentId = await seed(
            world,
            `Is the cart shared? ${S([
              { tool: "bash", args: { command: "sleep 30" } },
              { text: "never" },
            ])}`,
            [],
            // On Claude Code by the intent's own suggestion, over the goal's default (Pi).
            on === "cc"
              ? { instanceId: CC, model: "claude-haiku-4-5" }
              : undefined,
          );
          await onStore(world, (store) =>
            store.addIntent(
              { callerScope: `${TARGET}/operator`, targetId: TARGET },
              {
                operationId: "op-int-next",
                goalId: "goal-1",
                intentId: "int-next",
                question: `Next? ${S([{ text: "ok" }])}`,
                anchorObservationIds: [],
                addressesDimension: null,
              },
            ),
          );
          const runNext = () =>
            world.run(
              Effect.flatMap(RunSupervisor, (supervisor) =>
                Effect.result(supervisor.start(input(world, "int-next"))),
              ),
            );

          const starting = world.run(
            Effect.flatMap(RunSupervisor, (supervisor) =>
              Effect.result(supervisor.start(input(world, intentId))),
            ),
          );
          await inPrompt.promise;
          const rows = await attemptsOf(world, intentId);
          expect(rows[0]?.harness_instance_id).toBe(on === "pi" ? PI : CC);
          const stopping = world.run(
            Effect.flatMap(RunSupervisor, (supervisor) =>
              Effect.result(
                supervisor.stop(rows[0]?.id ?? "", "wrong cart, stop it"),
              ),
            ),
          );
          // The stopped start's session is being ended: its place under "Run at most (whole
          // target)" (1) is not yet given back — its process may still act on the target.
          await inEnd.promise;
          const whileEnding = await runNext();
          expect(whileEnding._tag).toBe("Failure");
          if (whileEnding._tag === "Failure")
            expect(whileEnding.failure.reason).toBe("target_at_capacity");
          ending.resolve();
          opening.resolve();
          expect((await stopping)._tag).toBe("Success");
          const answer = await starting;
          expect(answer._tag).toBe("Failure");
          if (answer._tag === "Failure")
            expect(answer.failure.reason).toBe("stopped");

          // The session ended, its place is free: the next intent's run is accepted.
          const after = await runNext();
          expect(after._tag).toBe("Success");

          // A start that could not start (F5), with the operator's reason kept.
          const [row] = await attemptsOf(world, intentId);
          expect(row?.status).toBe("interrupted");
          expect(row?.start_refusal).toBe(
            "stopped by the operator while it started",
          );
          expect(row?.stop_reason).toBe("wrong cart, stop it");
          expect((await intentOf(world, intentId))?.status).toBe("open");
          // Stopped by the operator in its opening prompt: paused for them, never one Plan
          // automatically starts again (goal port D1, seen live).
          const events = await onStore(world, (store) =>
            store.intentEvents(intentId),
          );
          expect(
            events
              .filter((event) => event.kind === "intent.chain.paused")
              .map((event) => JSON.stringify(event.payload)),
          ).toEqual([expect.stringContaining('"startStopped":true')]);
          expect(
            (
              await onStore(world, (store) =>
                store.dispatchableIntents("goal-1"),
              )
            ).map((each) => each.intentId),
          ).not.toContain(intentId);
          await until(
            () => intentOf(world, "int-next"),
            (intent) => intent?.status !== "claimed",
          );
        } finally {
          inPrompt.resolve();
          opening.resolve();
          ending.resolve();
          await world.dispose();
        }
      }, 90_000);
    }
  },
);

/* ── The folder at the moment a stopped start is answered (goal port P7) ─────── */

describe.skipIf(!hasPi)(
  "the folder of a stopped start when its answer goes out (goal port P7, P6 review L2/N1)",
  () => {
    for (const on of ["pi", "cc"] as const) {
      test(`on ${on === "pi" ? "Pi" : "Claude Code"}: a Run of another intent in the same folder, made the instant the start answers "stopped", is accepted`, async () => {
        let entered: () => void = () => undefined;
        const inPrompt = new Promise<void>((resolve) => {
          entered = resolve;
        });
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const world = await newWorld({
          parkOpening: { entered, gate, on },
        });
        try {
          const intentId = await seed(
            world,
            `Is the cart shared? ${S([
              { tool: "bash", args: { command: "sleep 30" } },
              { text: "never" },
            ])}`,
            [],
            on === "cc"
              ? { instanceId: CC, model: "claude-haiku-4-5" }
              : undefined,
          );
          await onStore(world, (store) =>
            store.addIntent(
              { callerScope: `${TARGET}/operator`, targetId: TARGET },
              {
                operationId: "op-int-next",
                goalId: "goal-1",
                intentId: "int-next",
                question: `Next? ${S([{ text: "ok" }])}`,
                anchorObservationIds: [],
                addressesDimension: null,
              },
            ),
          );
          // The next Run is made in the same fiber, the moment the start's answer
          // resumes it — before anything the stopped run does after answering. No
          // polling: the folder must already be free when "stopped" goes out.
          const both = world.run(
            Effect.flatMap(RunSupervisor, (supervisor) =>
              Effect.flatMap(
                Effect.result(supervisor.start(input(world, intentId))),
                (first) =>
                  Effect.map(
                    Effect.result(supervisor.start(input(world, "int-next"))),
                    (next) => ({ first, next }),
                  ),
              ),
            ),
          );
          await inPrompt;
          const rows = await attemptsOf(world, intentId);
          const stopped = await world.run(
            Effect.flatMap(RunSupervisor, (supervisor) =>
              Effect.result(
                supervisor.stop(rows[0]?.id ?? "", "wrong cart, stop it"),
              ),
            ),
          );
          expect(stopped._tag).toBe("Success");
          release();
          const { first, next } = await both;
          expect(first._tag).toBe("Failure");
          if (first._tag === "Failure")
            expect(first.failure.reason).toBe("stopped");
          expect(next._tag).toBe("Success");
          await until(
            () => intentOf(world, "int-next"),
            (intent) => intent?.status !== "claimed",
          );
        } finally {
          release();
          await world.dispose();
        }
      }, 90_000);
    }

    test("on Pi: a finalizer cut short by a defect ends the stopped start's session before it frees the folder", async () => {
      let entered: () => void = () => undefined;
      const inPrompt = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const world = await newWorld({
        parkOpening: { entered, gate },
        dieOnInterrupt: "pi",
      });
      try {
        const intentId = await seed(
          world,
          `Is the cart shared? ${S([
            { tool: "bash", args: { command: "sleep 30" } },
            { text: "never" },
          ])}`,
          [],
        );
        const starting = world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            Effect.result(supervisor.start(input(world, intentId))),
          ),
        );
        await inPrompt;
        const [pid] = await until(
          async () => piPids(world).filter(alive),
          (pids) => pids.length === 1,
        );
        const rows = await attemptsOf(world, intentId);
        await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            Effect.result(supervisor.stop(rows[0]?.id ?? "", "stop it")),
          ),
        );
        release();
        expect((await starting)._tag).toBe("Failure");
        // The defect skipped the finalizer's own end: the backstop ended the Pi
        // process, as well as freeing the folder.
        await until(
          async () => (pid === undefined ? false : alive(pid)),
          (living) => !living,
          10_000,
        );
        if (containment?._tag === "available") {
          const session = rows[0]?.harness_session_id ?? "";
          await until(
            async () => activeScopes(`${PREFIX}${session}`),
            (units) => units.length === 0,
            10_000,
          );
        }
      } finally {
        release();
        await world.dispose();
      }
    }, 60_000);

    test("on Pi: the backstop frees the folder even when ending the session dies too (goal port P8, P7 review L3)", async () => {
      let entered: () => void = () => undefined;
      const inPrompt = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const world = await newWorld({
        parkOpening: { entered, gate },
        dieOnInterrupt: "pi",
        dieOnEnd: "pi",
      });
      try {
        const intentId = await seed(
          world,
          `Is the cart shared? ${S([
            { tool: "bash", args: { command: "sleep 30" } },
            { text: "never" },
          ])}`,
          [],
        );
        await onStore(world, (store) =>
          store.addIntent(
            { callerScope: `${TARGET}/operator`, targetId: TARGET },
            {
              operationId: "op-int-after",
              goalId: "goal-1",
              intentId: "int-after",
              question: `After? ${S([{ text: "ok" }])}`,
              anchorObservationIds: [],
              addressesDimension: null,
            },
          ),
        );
        const starting = world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            Effect.result(supervisor.start(input(world, intentId))),
          ),
        );
        await inPrompt;
        const rows = await attemptsOf(world, intentId);
        await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            Effect.result(supervisor.stop(rows[0]?.id ?? "", "stop it")),
          ),
        );
        release();
        expect((await starting)._tag).toBe("Failure");
        // Both the finalizer's interrupt and the backstop's end died: its place is given back
        // all the same, so a Run of another intent is accepted.
        const next = await until(
          () =>
            world.run(
              Effect.flatMap(RunSupervisor, (supervisor) =>
                Effect.result(supervisor.start(input(world, "int-after"))),
              ),
            ),
          (result) =>
            result._tag === "Success" ||
            result.failure.reason !== "target_at_capacity",
          10_000,
        );
        expect(next._tag).toBe("Success");
      } finally {
        release();
        await world.dispose();
      }
    }, 60_000);
  },
);

/* ── An end that hangs (goal port slice F, P8 review F2; W1) ───────────────── */

describe.skipIf(!hasPi)(
  "a worker session whose end hangs: its process is killed before its place is given back (goal port slice F, P8 review F2; W1)",
  () => {
    /** Starts a Pi worker that runs a long command, Stops it, and answers what was left. */
    const stopWhileRunning = async (options: {
      readonly forceSurvives?: "pi";
    }) => {
      const world = await newWorld({
        hangOnEnd: "pi",
        askTimeout: "2 seconds",
        ...options,
      });
      try {
        const intentId = await seed(
          world,
          `Is the cart shared? ${S([
            { tool: "bash", args: { command: "sleep 30" } },
            { text: "never" },
          ])}`,
          [],
        );
        await onStore(world, (store) =>
          store.addIntent(
            { callerScope: `${TARGET}/operator`, targetId: TARGET },
            {
              operationId: "op-int-after",
              goalId: "goal-1",
              intentId: "int-after",
              question: `After? ${S([{ text: "ok" }])}`,
              anchorObservationIds: [],
              addressesDimension: null,
            },
          ),
        );
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        const [pid] = await until(
          async () => piPids(world).filter(alive),
          (pids) => pids.length === 1,
        );
        await until(
          async () => requestsWith("Is the cart shared?").length,
          (count) => count > 0,
        );
        await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            Effect.result(supervisor.stop(started.attemptId, "stop it")),
          ),
        );
        /** Whether another intent's Run is accepted, and whether Pi was gone by then. */
        let goneAtAccept: boolean | undefined;
        const next = await until(
          async () => {
            const result = await world.run(
              Effect.flatMap(RunSupervisor, (supervisor) =>
                Effect.result(supervisor.start(input(world, "int-after"))),
              ),
            );
            if (result._tag === "Success") goneAtAccept = !alive(pid ?? 0);
            return result;
          },
          (result) =>
            result._tag === "Success" ||
            result.failure.reason !== "target_at_capacity",
          // The supervisor's bounded end (2 s here), then its force stop.
          options.forceSurvives === undefined ? 20_000 : 9_000,
        ).catch(() => undefined);
        return { next, goneAtAccept, pid: pid ?? 0 };
      } finally {
        await world.dispose();
      }
    };

    test("on Pi: the hung end runs out, the process is killed, and only then is its place given back", async () => {
      const outcome = await stopWhileRunning({});
      expect(outcome.next?._tag).toBe("Success");
      expect(outcome.goneAtAccept).toBe(true);
    }, 60_000);

    test("on Pi: a process the force stop cannot confirm gone is logged, and its place is given back all the same (W1: no folder to hold)", async () => {
      // Until W1 such an attempt held the target's folder for the process's life. Each
      // attempt now has its own folder, and Stop/End stay bounded: the place goes back
      // once the bounded end and force stop have run, and the survivor is logged.
      const outcome = await stopWhileRunning({ forceSurvives: "pi" });
      expect(outcome.next?._tag).toBe("Success");
    }, 60_000);
  },
);

/* ── A Pi worker whose process dies ─────────────────────────────────────────── */

describe.skipIf(!hasPi)(
  "a Pi worker whose process dies mid-run (goal port P5)",
  () => {
    test("the attempt settles without advancing the chain, the intent is open to Resume, and its place is free", async () => {
      const world = await newWorld({});
      try {
        const intentId = await seed(
          world,
          `Can two carts share a code? ${S([
            { tool: "bash", args: { command: "sleep 30" } },
            { text: "never" },
          ])}`,
          [{ harness: CC, model: "claude-haiku-4-5" }],
        );
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        const [pid] = await until(
          async () => piPids(world).filter(alive),
          (pids) => pids.length === 1,
        );
        await until(
          async () => requestsWith("Can two carts share a code?").length,
          (count) => count > 0,
        );
        process.kill(pid ?? 0, "SIGKILL");
        const rows = await until(
          () => attemptsOf(world, intentId),
          (each) => each[0]?.status !== "running",
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]?.id).toBe(started.attemptId);
        expect(["uncertain", "failed"]).toContain(rows[0]?.status ?? "");
        const intent = await until(
          () => intentOf(world, intentId),
          (row) => row?.status === "open",
        );
        expect(intent?.status).toBe("open");
        // Its place is free: a run of another intent is not refused target_at_capacity. It
        // is answered at once, whatever it is.
        const other = await onStore(world, (store) =>
          store.addIntent(
            { callerScope: `${TARGET}/operator`, targetId: TARGET },
            {
              operationId: "op-int-other",
              goalId: "goal-1",
              intentId: "int-other",
              question: `Another? ${S([{ text: "ok" }])}`,
              anchorObservationIds: [],
              addressesDimension: null,
            },
          ),
        );
        void other;
        const second = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            Effect.result(supervisor.start(input(world, "int-other"))),
          ),
        );
        expect(second._tag).toBe("Success");
        await until(
          () => intentOf(world, "int-other"),
          (row) => row?.status !== "claimed",
        );
      } finally {
        await world.dispose();
      }
    }, 90_000);
  },
);

/* ── A task that changes while its worker runs (slice F fix 1, F review M1) ──────── */

describe.skipIf(!hasPi)(
  "a task that changes while its worker runs (slice F fix 1, F review M1)",
  () => {
    const FINAL = "WORKER-FINAL: a coupon applies once.";
    /** What a "revision N is out" message says; none may reach a running worker. */
    const NOTICE = "of your task is out";

    /** The operator adds an intent beside the worker's: a new revision of its task. */
    const addNeighbour = (world: World) =>
      onStore(world, (store) =>
        store.addIntent(
          { callerScope: `${TARGET}/operator`, targetId: TARGET },
          {
            operationId: "op-int-neighbour",
            goalId: "goal-1",
            intentId: "int-neighbour",
            question: "Does a refund restore the coupon?",
            anchorObservationIds: [],
            addressesDimension: null,
          },
        ),
      );

    /** The goal's default worker runs on `harness`. */
    const workerOn = (world: World, harness: string) =>
      onStore(world, (store) =>
        Effect.gen(function* () {
          const settings = yield* store.goalSettings("goal-1");
          yield* store.saveGoalSettings(
            "goal-1",
            {
              ...settings.settings,
              defaultWorker: {
                definitionId: "worker",
                pill: { harness, model: null, thinking: null },
              },
            },
            settings.version,
          );
        }),
      );

    /** The bit tool calls one attempt made, `:refused` where the gate refused one. */
    const callsOf = (from: number, attemptId: string) =>
      toolCalls
        .slice(from)
        .filter((call) => call.attemptId === attemptId)
        .map((call) => `${call.name ?? "?"}${call.refused ? ":refused" : ""}`);

    test("on Pi: bit's tools arrive as bit_<tool>, and Running now and the activity line name them bare (goal port D1, C1 review lead)", async () => {
      const world = await newWorld({});
      try {
        const intentId = await seed(
          world,
          `Is the cart bound? ${S([
            { tool: "bit_read_task", args: {} },
            { tool: "bash", args: { command: heldCall(world.workspace) } },
            { text: FINAL },
          ])}`,
          [],
        );
        const from = toolCalls.length;
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        await until(
          async () => callsOf(from, started.attemptId),
          (calls) => calls.includes("read_task"),
        );
        // In its held call: the bash call has been narrated after read_task.
        const actions = await until(
          async () =>
            (
              await world.run(
                Effect.flatMap(WorkerActivity, (activity) =>
                  activity.of(started.attemptId),
                ),
              )
            )?.lastActions ?? [],
          (each) => each.some((line) => line.startsWith("bash:")),
        );
        expect(actions[0]).toStartWith("read_task:");
        expect(actions.some((line) => line.startsWith("bit_"))).toBe(false);
        const summary = await world.run(
          Effect.flatMap(RunNarrations, (narrations) =>
            narrations.activity({
              _tag: "attempt",
              attemptId: started.attemptId,
            }),
          ),
        );
        expect(summary?.lastTool).toBe("bash");
        expect(summary?.calls).toBeGreaterThanOrEqual(2);
        releaseCall(world.workspace);
        await until(
          () => attemptsOf(world, intentId),
          (rows) => rows[0]?.status !== "running",
          60_000,
        );
      } finally {
        await world.dispose();
      }
    }, 90_000);

    test("on Pi: the write after the change is refused, the worker reads revision 2 and records, and its own final reply ends the attempt: no notice, no extra turn", async () => {
      const world = await newWorld({ gateWrites: true });
      try {
        const marker = `pi-m1-${randomBytes(3).toString("hex")}`;
        const intentId = await seed(
          world,
          `Can a coupon apply twice (${marker})? ${S([
            { tool: "bash", args: { command: "sleep 3" } },
            { tool: "bit_record_observation", args: {} },
            { tool: "bit_read_task", args: {} },
            { tool: "bit_record_observation", args: {} },
            { tool: "bit_end_attempt", args: {} },
            { text: FINAL },
          ])}`,
          [],
        );
        const from = toolCalls.length;
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        // It has read revision 1 and is in its three-second sleep, mid-turn: longer than
        // the old watcher's two seconds, so a queued notice would have been sent by now.
        await until(
          async () => callsOf(from, started.attemptId),
          (calls) => calls.includes("read_task"),
        );
        await addNeighbour(world);
        await until(
          () => attemptsOf(world, intentId),
          (rows) => rows[0]?.status !== "running",
          60_000,
        );
        // It ended its attempt itself (bug-forge C3), so it was not reminded.
        expect(callsOf(from, started.attemptId)).toEqual([
          "read_task",
          "record_observation:refused",
          "read_task",
          "record_observation",
          "end_attempt",
        ]);
        const mine = model.requests.filter((request) =>
          request.messages.some((message) => message.text.includes(marker)),
        );
        expect(
          mine.some((request) =>
            request.messages.some((message) => message.text.includes(NOTICE)),
          ),
        ).toBe(false);
        // Nothing was asked of the model after its final reply.
        expect(
          mine.some((request) =>
            request.messages.some(
              (message) =>
                message.role === "assistant" && message.text.includes(FINAL),
            ),
          ),
        ).toBe(false);
        const transcript = await Effect.runPromise(
          world.pi.messages(started.harnessSessionId),
        );
        const replies = transcript.filter(
          (entry) => entry.type === "assistant" && entry.text.trim() !== "",
        );
        expect(replies.at(-1)?.text).toBe(FINAL);
        expect(
          transcript.some(
            (entry) => entry.type === "user" && entry.text.includes(NOTICE),
          ),
        ).toBe(false);
      } finally {
        await world.dispose();
      }
    }, 90_000);

    test("on Claude Code: the write after the change is refused, the worker reads revision 2 and records, and its own final reply ends the attempt: no notice, no extra turn", async () => {
      let readSeen: () => void = () => undefined;
      const read = new Promise<void>((resolve) => {
        readSeen = resolve;
      });
      let release: () => void = () => undefined;
      const changed = new Promise<void>((resolve) => {
        release = resolve;
      });
      let acted = false;
      const world = await newWorld({
        gateWrites: true,
        // The worker's one turn: read, then wait while the task changes, then the write the
        // gate refuses, the re-read, the write, and its final reply. Only the first message:
        // a notice queued behind it would be a second turn with the usual reply.
        ccAct: async ({ content, call }) => {
          if (acted || !content.includes("bit_read_task")) return undefined;
          acted = true;
          await call("read_task");
          readSeen();
          await changed;
          await call("record_observation");
          await call("read_task");
          await call("record_observation");
          await call("end_attempt");
          return FINAL;
        },
      });
      try {
        const intentId = await seed(world, "Can a coupon apply twice?", []);
        await workerOn(world, CC);
        const from = toolCalls.length;
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        await read;
        await addNeighbour(world);
        // Mid-turn for longer than the old watcher's two seconds.
        await Bun.sleep(2_500);
        release();
        await until(
          () => attemptsOf(world, intentId),
          (rows) => rows[0]?.status !== "running",
          60_000,
        );
        // It ended its attempt itself (bug-forge C3), so it was not reminded.
        expect(callsOf(from, started.attemptId)).toEqual([
          "read_task",
          "record_observation:refused",
          "read_task",
          "record_observation",
          "end_attempt",
        ]);
        const sent = world.cli.sent.filter(
          (each) => each.sessionId === started.harnessSessionId,
        );
        // The trigger was the only message: no notice was queued into the running turn.
        expect(sent).toHaveLength(1);
        expect(sent.some((each) => each.content.includes(NOTICE))).toBe(false);
        const replies = (
          world.cli.transcripts.get(started.harnessSessionId) ?? []
        ).filter((entry) => entry.type === "assistant");
        expect(replies).toHaveLength(1);
        expect(JSON.stringify(replies.at(-1)?.message)).toContain(FINAL);
      } finally {
        release();
        await world.dispose();
      }
    }, 90_000);
  },
);

/* ── The goal loop on the two harnesses (goal port B1, 6c decisions 3 and 4) ───── */

/** A second intent of the seeded goal, open and waiting to run. */
const addIntent = (
  world: World,
  intentId: string,
  question: string,
  intentSuggestion?: { readonly instanceId: string; readonly model: string },
) =>
  onStore(world, (store) =>
    store.addIntent(
      { callerScope: `${TARGET}/operator`, targetId: TARGET },
      {
        operationId: `op-${intentId}`,
        goalId: "goal-1",
        intentId,
        question,
        anchorObservationIds: [],
        addressesDimension: null,
        ...(intentSuggestion === undefined
          ? {}
          : {
              suggestedInstanceId: intentSuggestion.instanceId,
              suggestedModel: intentSuggestion.model,
            }),
      },
    ),
  );

const beginLoop = (world: World) =>
  world.run(Effect.flatMap(GoalLoop, (loop) => loop.begin));

const announceChange = (world: World) =>
  world.run(
    Effect.flatMap(LoopSignals, (signals) =>
      PubSub.publish(signals.published, {
        _tag: "goalChanged",
        targetId: TARGET,
        goalId: "goal-1",
      }),
    ),
  );

const stopAs = (
  world: World,
  attemptId: string,
  reason: string,
  message: string,
  roundId = "rnd-stop",
) =>
  world.run(
    Effect.flatMap(RunSupervisor, (supervisor) =>
      Effect.result(
        supervisor.plannerStop({
          targetId: TARGET,
          goalId: "goal-1",
          roundId,
          attemptId,
          reason,
          message,
          callerScope: `${TARGET}/round/${roundId}`,
          operationId: `op-${message.slice(0, 8)}`,
          messageId: `msg${randomBytes(8).toString("hex")}`,
        }),
      ),
    ),
  );

describe.skipIf(!hasPi)(
  "the goal loop starts intents by itself on each harness (goal port B1, 6c decision 3)",
  () => {
    test("on Pi: the oldest open intent starts automatically, the second only once the first's chain let the folder go and its process is gone", async () => {
      const world = await newWorld({ loop: true });
      try {
        const first = await seed(
          world,
          `Is the coupon single use? ${S([{ text: "LOOP-PI-1 looked." }])}`,
          [],
        );
        await addIntent(
          world,
          "int-second",
          `Is the cart bound? ${S([{ text: "LOOP-PI-2 looked." }])}`,
        );
        await beginLoop(world);
        const second = await until(
          () => attemptsOf(world, "int-second"),
          (rows) => rows.some((row) => row.status !== "running"),
          60_000,
        );
        const firstRows = await attemptsOf(world, first);
        expect(firstRows).toHaveLength(1);
        expect(second).toHaveLength(1);
        for (const row of [...firstRows, ...second]) {
          expect(row.started_automatically).toBe(1);
          expect(row.harness_instance_id).toBe(PI);
        }
        // Run at most 1: the second started after the first ended.
        expect(second[0]?.started_at ?? 0).toBeGreaterThanOrEqual(
          firstRows[0]?.ended_at ?? Number.MAX_SAFE_INTEGER,
        );
        // Its session was opened only once the first's Pi process had gone.
        expect(
          world.calls.filter((call) => call.startsWith("create:")),
        ).toEqual(["create:pi", "create:pi"]);
        // The first's chain recorded nothing, so it was left open for the operator: the loop
        // does not start it again.
        await Bun.sleep(300);
        expect(await attemptsOf(world, first)).toHaveLength(1);
      } finally {
        await world.dispose();
      }
    }, 120_000);

    test("on Claude Code: an intent suggested onto the CC instance starts there automatically; the graph changing under it — an intent added, a dispatch check — sends the running worker nothing (slice F fix 1's rule under the loop)", async () => {
      const world = await newWorld({
        loop: true,
        ccHangs: (content) => content.includes("worker-attempt"),
      });
      try {
        const intentId = await seed(
          world,
          "Is the coupon bound to one cart?",
          [],
          { instanceId: CC, model: "claude-haiku-4-5" },
        );
        await beginLoop(world);
        const rows = await until(
          () => attemptsOf(world, intentId),
          (each) => each.length > 0,
        );
        expect(rows[0]?.harness_instance_id).toBe(CC);
        expect(rows[0]?.started_automatically).toBe(1);
        const session = rows[0]?.harness_session_id ?? "";
        await until(
          async () =>
            world.cli.sent.filter((each) => each.sessionId === session).length,
          (count) => count > 0,
        );
        // It has read its task (revision 1)…
        await taskOf?.(rows[0]?.id ?? "");
        // …and the graph changes while it works: an intent added (Run at most 1 keeps it
        // waiting), and the checks that follow.
        await addIntent(world, "int-later", "Is the voucher single use?");
        await world.run(
          Effect.flatMap(LoopSignals, (signals) =>
            PubSub.publish(signals.published, {
              _tag: "intentOpened",
              targetId: TARGET,
              goalId: "goal-1",
              intentId: "int-later",
            }),
          ),
        );
        await announceChange(world);
        await Bun.sleep(800);
        const toWorker = world.cli.sent.filter(
          (each) => each.sessionId === session,
        );
        expect(toWorker).toHaveLength(1);
        expect(
          toWorker.some((each) => each.content.includes("task-revision")),
        ).toBe(false);
        expect(await attemptsOf(world, "int-later")).toHaveLength(0);
        // Its task did move: the gate would tell it at its next write.
        const task = (await taskOf?.(rows[0]?.id ?? "")) as {
          revision?: number;
        };
        expect(task.revision).toBe(2);
        await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.stop(rows[0]?.id ?? ""),
          ),
        );
      } finally {
        await world.dispose();
      }
    }, 60_000);

    test("a down instance is refused by name, recorded on the intent once, and tried again only on the next check", async () => {
      const world = await newWorld({ loop: true, piDown: true });
      try {
        const intentId = await seed(world, "Is the coupon single use?", []);
        await beginLoop(world);
        const refused = await until(
          () => onStore(world, (store) => store.intentEvents(intentId)),
          (events) =>
            events.some((event) => event.kind === "intent.dispatch.refused"),
        );
        const event = refused.find(
          (each) => each.kind === "intent.dispatch.refused",
        );
        expect(JSON.stringify(event?.payload)).toContain("Pi test");
        expect(
          (event?.payload as { reason?: string } | undefined)?.reason,
        ).toBe("harness_not_ready");
        // No loop: nothing more happens until a check.
        await Bun.sleep(500);
        await announceChange(world);
        await Bun.sleep(500);
        const after = await onStore(world, (store) =>
          store.intentEvents(intentId),
        );
        expect(
          after.filter((each) => each.kind === "intent.dispatch.refused"),
        ).toHaveLength(1);
        expect(await attemptsOf(world, intentId)).toHaveLength(0);
        expect((await intentOf(world, intentId))?.status).toBe("open");
      } finally {
        await world.dispose();
      }
    }, 60_000);
  },
);

describe.skipIf(!hasPi)(
  "stop_attempt on each harness (goal port B1, 6c decision 4)",
  () => {
    test("on Pi: the stop message goes in as a Pi steer before the stop, the process is gone before the next worker opens, which starts from the message; the stopped attempt's transcript never quotes it", async () => {
      const world = await newWorld({});
      try {
        const intentId = await seed(
          world,
          `Can a refund be issued twice? ${S([
            { tool: "bash", args: { command: heldCall(world.workspace) } },
            { text: "Done." },
            { text: "summary" },
          ])}`,
          [{ harness: PI, model: "fake/fake-1" }],
        );
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        expect(started.instanceId).toBe(PI);
        // Mid-turn: its bash call is running.
        await until(
          async () => requestsWith("Can a refund be issued twice").length,
          (count) => count > 0,
        );
        const stopped = await stopAs(
          world,
          started.attemptId,
          "Out of scope",
          "STOP-PI: the refund API is out of scope for this goal.",
        );
        expect(stopped._tag).toBe("Success");
        if (stopped._tag === "Success") {
          expect(stopped.success.messageDelivered).toBe(true);
          expect(stopped.success.status).toBe("interrupted");
        }
        // A second stop is refused.
        const again = await stopAs(
          world,
          started.attemptId,
          "Looping",
          "again",
        );
        expect(again._tag).toBe("Failure");
        // The message reached Pi as a steer, before the stop.
        const steer = world.calls.findIndex(
          (call) => call.startsWith("steer:pi:") && call.includes("STOP-PI"),
        );
        const interrupt = world.calls.indexOf("interrupt:pi");
        expect(steer).toBeGreaterThanOrEqual(0);
        expect(interrupt).toBeGreaterThan(steer);
        // The chain moves on: worker 2 starts, from the stop message.
        const rows = await until(
          () => attemptsOf(world, intentId),
          (each) => each.length === 2,
        );
        // Worker 2 runs the same script, and need not wait in it.
        releaseCall(world.workspace);
        const stoppedRow = rows[0];
        expect(stoppedRow?.status).toBe("interrupted");
        expect(stoppedRow?.stopped_by).toBe("planner");
        expect(stoppedRow?.stop_reason).toBe("Out of scope");
        expect(stoppedRow?.stop_message).toBe(
          "STOP-PI: the refund API is out of scope for this goal.",
        );
        expect(stoppedRow?.handoff_state).toBe("not_asked");
        // The first Pi process was gone before the next worker's session opened.
        const creates = world.calls.filter((call) =>
          call.startsWith("create:"),
        );
        expect(creates).toEqual(["create:pi", "create:pi"]);
        expect(world.calls.indexOf("ended:pi")).toBeLessThan(
          world.calls.lastIndexOf("create:pi"),
        );
        // Worker 2 was handed the stop message as its handoff note.
        await until(
          async () => requestsWith("STOP-PI").length,
          (count) => count > 0,
        );
        // A later worker reading the stopped attempt never sees the message.
        const read = renderTranscript(
          await world.run(
            world.pi.messages(stoppedRow?.harness_session_id ?? ""),
          ),
        );
        expect(read).not.toContain("STOP-PI");
        await until(
          () => intentOf(world, intentId),
          (row) => row?.status !== "claimed",
          60_000,
        );
      } finally {
        await world.dispose();
      }
    }, 120_000);

    test("on Claude Code: the stop message goes in as a Send now before the interrupt, the chain moves on from it, and the transcript names it without quoting it", async () => {
      const world = await newWorld({
        ccHangs: (content) => content.includes("worker-attempt"),
      });
      try {
        const intentId = await seed(
          world,
          "Is the coupon bound to one cart?",
          [{ harness: CC, model: "claude-haiku-4-5" }],
          { instanceId: CC, model: "claude-haiku-4-5" },
        );
        const started = await world.run(
          Effect.flatMap(RunSupervisor, (supervisor) =>
            supervisor.start(input(world, intentId)),
          ),
        );
        expect(started.instanceId).toBe(CC);
        await until(
          async () => world.cli.sent.length,
          (count) => count > 0,
        );
        const stopped = await stopAs(
          world,
          started.attemptId,
          "Premise disproven",
          "STOP-CC: obs_1 already shows the cart id is checked.",
        );
        expect(stopped._tag).toBe("Success");
        if (stopped._tag === "Success") {
          expect(stopped.success.messageDelivered).toBe(true);
          // Stopped, first-hand: not the "succeeded" of the turn the Send now cut short.
          expect(stopped.success.status).toBe("interrupted");
        }
        // The message went in as a Send now; the CLI was closed only after it. (The Send now
        // itself ends the running turn on Claude Code, so the session may already be idle
        // when the stop's interrupt is asked for.)
        const now = world.cli.trail.findIndex(
          (each) => each.startsWith("now:") && each.includes("STOP-CC"),
        );
        expect(now).toBeGreaterThanOrEqual(0);
        await until(
          async () => world.cli.trail.indexOf("close"),
          (index) => index > now,
        );
        const rows = await until(
          () => attemptsOf(world, intentId),
          (each) => each.length === 2,
        );
        expect(rows[0]?.stopped_by).toBe("planner");
        expect(rows[1]?.harness_instance_id).toBe(CC);
        // Worker 2's task — what its bit_read_task answers — carries the stop message as its
        // handoff note (since slice F a worker's message only points at its task).
        const task = await until(
          async () =>
            JSON.stringify(
              registeredTasks.get(`attempt:${rows[1]?.id ?? ""}`) ?? {},
            ),
          (text) => text.includes("STOP-CC"),
        );
        expect(task).toContain("The planner stopped this attempt");
        // The stopped worker's transcript, as read_attempt renders it: named, not quoted.
        const read = renderTranscript(
          await world.run(world.cc.messages(rows[0]?.harness_session_id ?? "")),
        );
        expect(read).toContain("a stop message from the planner");
        expect(read).not.toContain("STOP-CC");
        await until(
          () => intentOf(world, intentId),
          (row) => row?.status !== "claimed",
        );
      } finally {
        await world.dispose();
      }
    }, 90_000);
  },
);

/* ── The wind-down on each harness (slice 6d, bug-forge B) ───────────────────── */

const windDownAs = (world: World, attemptId: string) =>
  world.run(
    Effect.flatMap(RunSupervisor, (supervisor) =>
      supervisor.windDown({
        targetId: TARGET,
        goalId: "goal-1",
        attemptId,
        why: "paused",
        minutes: 5,
      }),
    ),
  );

const pauseGoal = (world: World) =>
  onStore(world, (store) =>
    Effect.asVoid(
      store.setGoalPaused(
        { callerScope: `${TARGET}/operator`, targetId: TARGET },
        "goal-1",
        true,
      ),
    ),
  );

describe.skipIf(!hasPi)("the wind-down on each harness (slice 6d)", () => {
  test("on Pi: the request goes in as a Pi steer while a tool runs, is taken after it, the worker's answer is its handoff, its process is ended, and the chain holds", async () => {
    const world = await newWorld({});
    try {
      const intentId = await seed(
        world,
        `Can a voucher be applied twice? ${S([
          { tool: "bash", args: { command: heldCall(world.workspace) } },
          { text: "WOUND-PI: tried POST /voucher twice; next, two sessions." },
        ])}`,
        [
          { harness: PI, model: "fake/fake-1" },
          { harness: PI, model: "fake/fake-1" },
        ],
      );
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          supervisor.start(input(world, intentId)),
        ),
      );
      expect(started.instanceId).toBe(PI);
      await until(
        async () => requestsWith("Can a voucher be applied twice").length,
        (count) => count > 0,
      );
      await pauseGoal(world);
      const asked = await windDownAs(world, started.attemptId);
      expect(asked._tag).toBe("delivered");
      expect(
        world.calls.some(
          (call) =>
            call.startsWith("steer:pi:") && call.includes("wind-down-request"),
        ),
      ).toBe(true);
      releaseCall(world.workspace);
      // Pi takes it after the running bash returns, in the same session.
      await until(
        async () => requestsWith("The operator paused this goal").length,
        (count) => count > 0,
        30_000,
      );
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
        30_000,
      );
      expect(done?.completedAt).toBeNull();
      const rows = await attemptsOf(world, intentId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("interrupted");
      expect(rows[0]?.handoff_summary).toContain("WOUND-PI");
      expect(world.calls).toContain("ended:pi");
      for (const pid of piPids(world)) expect(alive(pid)).toBe(false);
      expect(
        (await onStore(world, (store) => store.pauseHeld(intentId)))
          ?.workerIndex,
      ).toBe(0);
    } finally {
      await world.dispose();
    }
  }, 90_000);

  test("on Claude Code: the request goes in as a Send now, which cuts the running turn; the answer to it is the handoff, and the CLI is closed", async () => {
    const world = await newWorld({
      ccHangs: (content) => content.includes("worker-attempt"),
      ccAct: async ({ content }) =>
        content.includes("wind-down-request")
          ? "WOUND-CC: read GET /cart; next, a second cart."
          : undefined,
    });
    try {
      const intentId = await seed(
        world,
        "Is the cart bound to one buyer?",
        [{ harness: CC, model: "claude-haiku-4-5" }],
        { instanceId: CC, model: "claude-haiku-4-5" },
      );
      const started = await world.run(
        Effect.flatMap(RunSupervisor, (supervisor) =>
          supervisor.start(input(world, intentId)),
        ),
      );
      expect(started.instanceId).toBe(CC);
      await until(
        async () => world.cli.sent.length,
        (count) => count > 0,
      );
      await pauseGoal(world);
      expect((await windDownAs(world, started.attemptId))._tag).toBe(
        "delivered",
      );
      // The CLI reads its input stream on its own: the Send now lands a moment later.
      const now = await until(
        async () =>
          world.cli.trail.findIndex(
            (each) =>
              each.startsWith("now:") && each.includes("wind-down-request"),
          ),
        (index) => index >= 0,
      );
      const done = await until(
        () => intentOf(world, intentId),
        (intent) => intent?.status === "open",
        30_000,
      );
      expect(done?.completedAt).toBeNull();
      const rows = await attemptsOf(world, intentId);
      expect(rows[0]?.status).toBe("interrupted");
      expect(rows[0]?.handoff_summary).toBe(
        "WOUND-CC: read GET /cart; next, a second cart.",
      );
      await until(
        async () => world.cli.trail.indexOf("close"),
        (index) => index > now,
      );
    } finally {
      await world.dispose();
    }
  }, 60_000);
});
