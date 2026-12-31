/**
 * A planner round run whole for the fallback's tests (round fallback1): a real supervisor,
 * the real MCP listener and a real SQLite file. Only the models are scripted. Each session
 * plays what the test gives its stage and calls bit's tools over HTTP with the bearer it was
 * registered with, so what it may do is what the server lets it do.
 *
 * Two harnesses, of two model families and with the two ways of keeping a session: `claude`
 * stores no system prompt in its transcript, as Claude Code; `pi` stores it first, as Pi.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelPill } from "@bit/contracts";
import {
  Deferred,
  Effect,
  Layer,
  Logger,
  ManagedRuntime,
  PubSub,
  Queue,
  Redacted,
  Stream,
  type Duration,
} from "effect";

import { seedEveryTargetsTestAgents } from "../agent/testAgents";
import { SessionTasks } from "../agent/sessionTasks";
import type {
  AgentHarness,
  HarnessNarration,
  MessageEntry,
  TerminalOutcome,
} from "../harness/agentHarness";
import { HarnessTransportError } from "../harness/errors";
import {
  DriverKind,
  InstanceId,
  type HarnessInstance,
} from "../harness/identity";
import { HarnessResolver } from "../harness/resolver";
import { stubHarness } from "../harness/stubHarness";
import { ControlPlaneEndpoint } from "../http/controlPlane";
import { McpCredentials } from "../mcp/credentials";
import { McpCallCounter } from "../mcp/server";
import { openStartedGoal } from "../persistence/fixtures";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { operatorScope, type ObservationStore } from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { RunNarrations } from "../run/narration";
import { LoopSignals, type LoopSignal } from "../run/steering";
import { WorkerEndpoints } from "../run/supervisor";
import { PlanSupervisor } from "./planSupervisor";

export const TARGET = "shop";
export const GOAL = "g";
export const HOST = {
  callerScope: operatorScope(TARGET),
  targetId: TARGET,
} as const;

const PROTOCOL_VERSION = "2026-07-28";

export interface Answered {
  readonly status: number;
  readonly failed: boolean;
  readonly text: string;
  readonly data: Record<string, unknown>;
}

let nextRequest = 1;
const rpc = async (
  url: string,
  bearer: string,
  method: string,
  params: Record<string, unknown>,
) => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(typeof params["name"] === "string"
        ? { "mcp-name": params["name"] }
        : {}),
      authorization: bearer,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextRequest++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await response.text();
  return {
    status: response.status,
    result: text.startsWith("{")
      ? (JSON.parse(text) as { result?: Record<string, unknown> }).result
      : undefined,
  };
};

export const callTool = async (
  at: { readonly url: string; readonly bearer: string },
  name: string,
  args: Record<string, unknown> = {},
): Promise<Answered> => {
  const { status, result } = await rpc(at.url, at.bearer, "tools/call", {
    name,
    arguments: args,
  });
  const text =
    (result?.["content"] as { text?: string }[] | undefined)?.[0]?.text ?? "";
  return {
    status,
    failed: result?.["isError"] === true,
    text,
    data:
      (result?.["structuredContent"] as Record<string, unknown> | undefined) ??
      (text.startsWith("{")
        ? (JSON.parse(text) as Record<string, unknown>)
        : {}),
  };
};

/** One scripted session, as its script drives it. */
export interface Agent {
  readonly on: "claude" | "pi";
  readonly sessionId: string;
  readonly model: string;
  readonly system: string;
  readonly prompt: string;
  /** Where its tools are, and the bearer it was given for them. */
  readonly at: { readonly url: string; readonly bearer: string };
  readonly tools: () => Promise<readonly string[]>;
  readonly call: (
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<Answered>;
  readonly say: (text: string) => void;
  /** The filter stops its answer, as bit is told live; `stored`: its harness keeps it too. */
  readonly stopped: (words: string, stored: boolean) => void;
  /** Its session ends with an error. */
  readonly fail: (message: string) => void;
  readonly steers: string[];
  /** How its session was read back, each time. */
  readonly reads: unknown[];
  /** Resolves when its session is interrupted. */
  readonly interrupted: Promise<void>;
  /** What it does when it is prompted again after its turn ended. */
  readonly onceMore: (play: Play) => void;
}

export type Play = (agent: Agent) => Promise<void> | void;
export type Stage =
  | "butler"
  | "planner"
  | "evaluator"
  | "fallback"
  // An intent's workers, and who looks at their runs (round workerfb1).
  | "worker"
  | "worker-evaluator";

/** What each stage's sessions do, in the order they are opened. */
export type Plays = Partial<Record<Stage, readonly Play[]>>;

/** The same, taken off one by one, with nothing for a stage that has none. */
export const queued = (plays: Plays): Record<Stage, Play[]> => ({
  butler: [...(plays.butler ?? [])],
  planner: [...(plays.planner ?? [])],
  evaluator: [...(plays.evaluator ?? [])],
  fallback: [...(plays.fallback ?? [])],
  worker: [...(plays.worker ?? [])],
  "worker-evaluator": [...(plays["worker-evaluator"] ?? [])],
});

const instanceOf = (
  on: "claude" | "pi",
  models: HarnessInstance["models"],
): HarnessInstance => ({
  instanceId: InstanceId.make(on === "claude" ? "claude-code" : "pi"),
  driver: DriverKind.make(on === "claude" ? "claude-code" : "pi"),
  displayName: on === "claude" ? "Claude Code" : "Pi",
  version: "0",
  installed: true,
  auth: "unknown",
  defaultModel: models[0]?.id ?? "",
  models,
});

export const CLAUDE = instanceOf("claude", [
  { id: "opus", runs: "claude-opus-5-5" },
]);
export const PI = instanceOf("pi", [
  { id: "zai/glm-5.3" },
  { id: "zai/glm-5.3-flash" },
]);

export const ON_CLAUDE: ModelPill = {
  harness: InstanceId.make("claude-code"),
  model: "opus",
  thinking: null,
};
export const ON_PI: ModelPill = {
  harness: InstanceId.make("pi"),
  model: "zai/glm-5.3",
  thinking: null,
};

/** A session's interruption, for a script that waits for it. */
interface Cut {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}
const newCut = (): Cut => {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** One session of a scripted harness, which keeps it as its transcript folder would. */
export interface ScriptedSession {
  readonly model: string;
  readonly system: string;
  readonly entries: MessageEntry[];
  readonly events: Queue.Queue<HarnessNarration>;
  over: Deferred.Deferred<void, HarnessTransportError>;
  readonly cut: Cut;
  readonly steers: string[];
  readonly reads: unknown[];
  outcome: TerminalOutcome | undefined;
  onceMore: Play | undefined;
  tools: { stage: Stage; url: string; bearer: string } | undefined;
}

export const scripted = (
  instance: HarnessInstance,
  plays: Record<Stage, Play[]>,
  opened: { readonly stage: Stage; readonly agent: Agent }[],
  crashes: unknown[],
  /** The sessions it kept from before a restart of the server. */
  sessions = new Map<string, ScriptedSession>(),
): AgentHarness["Service"] => {
  const on = instance.driver === "pi" ? ("pi" as const) : ("claude" as const);
  const held = (id: string): ScriptedSession => {
    const session = sessions.get(id);
    if (session === undefined) throw new Error(`no session ${id}`);
    return session;
  };
  const end = (session: ScriptedSession, outcome: TerminalOutcome) => {
    if (session.outcome !== undefined) return;
    session.outcome = outcome;
    Queue.offerUnsafe(session.events, {
      type: "end",
      sequence: undefined,
      at: Date.now(),
      outcome,
      detail: { _tag: "turnEnded" } as unknown as HarnessNarration["detail"],
    });
    Deferred.doneUnsafe(session.over, Effect.void);
  };
  const entry = (
    type: string,
    text: string,
    more: Partial<MessageEntry> = {},
  ): MessageEntry => ({
    type,
    text,
    error: undefined,
    parts: [],
    model: undefined,
    at: Date.now(),
    ...more,
  });
  return stubHarness({
    instance,
    newSessionId: () => `${on}-${crypto.randomUUID()}`,
    createSession: (input) =>
      Effect.sync(() => {
        const id = input.sessionId ?? "chosen";
        sessions.set(id, {
          model: input.model,
          system: input.systemPrompt ?? "",
          entries:
            on === "pi" ? [entry("system", input.systemPrompt ?? "")] : [],
          events: Effect.runSync(Queue.unbounded<HarnessNarration>()),
          over: Deferred.makeUnsafe(),
          cut: newCut(),
          steers: [],
          reads: [],
          outcome: undefined,
          onceMore: undefined,
          tools: undefined,
        });
        return { id };
      }),
    registerMcpServer: (id, name, config) =>
      Effect.sync(() => {
        held(id).tools = {
          stage: name.replace(/^bit-/u, "") as Stage,
          url: config.url,
          bearer: Redacted.value(
            config.headers["authorization"] ?? Redacted.make(""),
          ),
        };
      }),
    prompt: (id, text, delivery) =>
      Effect.sync(() => {
        const session = held(id);
        const tools = session.tools;
        if (delivery?._tag === "steer" && session.outcome === undefined) {
          session.steers.push(text);
          session.entries.push(entry("user", text));
          return { delivered: true };
        }
        if (tools === undefined) throw new Error("prompted without its tools");
        session.entries.push(entry("user", text));
        // Another turn of a session whose last one ended: bit's reminder to a worker that
        // recorded no end. It says nothing more, unless its first play said what to do.
        const again = session.outcome !== undefined;
        if (again) {
          session.outcome = undefined;
          session.over = Deferred.makeUnsafe();
        }
        const agent: Agent = {
          on,
          sessionId: id,
          model: session.model,
          system: session.system,
          prompt: text,
          at: tools,
          tools: async () =>
            (
              (await rpc(tools.url, tools.bearer, "tools/list", {})).result?.[
                "tools"
              ] as { name: string }[]
            ).map((each) => each.name),
          call: async (name, args = {}) => {
            const callId = crypto.randomUUID();
            session.entries.push(
              entry("assistant", "", {
                parts: [
                  {
                    _tag: "toolCall",
                    callId,
                    tool: name,
                    input: JSON.stringify(args),
                  },
                ],
              }),
            );
            const answer = await callTool(tools, name, args);
            session.entries.push(
              entry("user", "", {
                parts: [
                  {
                    _tag: "toolResult",
                    callId,
                    tool: name,
                    output: answer.text,
                    failed: answer.failed,
                  },
                ],
              }),
            );
            return answer;
          },
          say: (words) => {
            session.entries.push(
              entry("assistant", words, {
                parts: [{ _tag: "reply", text: words }],
              }),
            );
          },
          stopped: (words, stored) => {
            if (stored)
              session.entries.push(
                entry("assistant", "", { safetyStop: words, error: words }),
              );
            Queue.offerUnsafe(session.events, {
              type: "error",
              sequence: undefined,
              at: Date.now(),
              outcome: undefined,
              detail: { _tag: "error", message: words },
              safetyStop: words,
            });
          },
          fail: (message) => {
            session.entries.push(entry("assistant", "", { error: message }));
            Queue.offerUnsafe(session.events, {
              type: "error",
              sequence: undefined,
              at: Date.now(),
              outcome: undefined,
              detail: { _tag: "error", message },
            });
            end(session, "failed");
          },
          steers: session.steers,
          reads: session.reads,
          interrupted: session.cut.promise,
          onceMore: (more) => {
            session.onceMore = more;
          },
        };
        if (again) {
          session.steers.push(text);
          const more = session.onceMore;
          session.onceMore = undefined;
          void (async () => {
            await more?.(agent);
            end(session, "succeeded");
          })();
          return { delivered: true };
        }
        opened.push({ stage: tools.stage, agent });
        const play = plays[tools.stage].shift();
        void (async () => {
          try {
            if (play === undefined)
              throw new Error(`nothing to play for ${tools.stage}`);
            await play(agent);
          } catch (cause) {
            crashes.push(cause);
          }
          end(session, "succeeded");
        })();
        return { delivered: true };
      }),
    waitForIdle: (id) => Deferred.await(held(id).over),
    sessionStatus: (id) =>
      Effect.sync(() => {
        const outcome = held(id).outcome;
        return outcome === undefined
          ? { activity: "running" as const }
          : { activity: "idle" as const, outcome };
      }),
    interruptSession: (id) =>
      Effect.sync(() => {
        held(id).cut.resolve();
        end(held(id), "interrupted");
        return true;
      }),
    endSession: (session) =>
      Effect.sync(() => {
        held(session.id).cut.resolve();
      }),
    sessionEvents: (id) => Stream.fromQueue(held(id).events),
    messages: (id, read) =>
      Effect.sync(() => {
        held(id).reads.push(read);
        return [...held(id).entries];
      }),
  });
};

/** Where each role's tools are, on the world's own listener. */
export const endpoints = Layer.effect(
  WorkerEndpoints,
  Effect.map(ControlPlaneEndpoint, (at) =>
    WorkerEndpoints.of({
      urls: Effect.succeed({
        mcp: at.mcpUrl,
        plannerMcp: at.plannerMcpUrl,
        fallbackMcp: at.fallbackMcpUrl,
        evaluatorMcp: at.evaluatorMcpUrl,
        workerEvaluatorMcp: at.workerEvaluatorMcpUrl,
        challengerMcp: at.challengerMcpUrl,
        butlerMcp: at.butlerMcpUrl,
        triagerMcp: at.triagerMcpUrl,
        reviewerMcp: at.reviewerMcpUrl,
        goalMcp: at.goalMcpUrl,
        importerMcp: at.importerMcpUrl,
      }),
    }),
  ),
);

/** A target with one running goal, whose main agent has a fallback unless `settings` says. */
export const fallbackWorld = async (
  plays: Plays,
  options: {
    readonly main?: ModelPill;
    /** `null`: the goal names none. */
    readonly fallback?: ModelPill | null;
    /** An instance whose harness is not ready, and why. */
    readonly down?: Partial<Record<"claude" | "pi", string>>;
    readonly evaluatorWait?: Duration.Input;
  } = {},
) => {
  const scratch = mkdtempSync(join(tmpdir(), "bit-fallback-stage-"));
  const workspace = join(scratch, "work");
  mkdirSync(workspace, { recursive: true });
  const opened: { readonly stage: Stage; readonly agent: Agent }[] = [];
  const crashes: unknown[] = [];
  const queues = queued(plays);
  const resolver = HarnessResolver.fromEntries(
    ([CLAUDE, PI] as const).map((instance) => {
      const why = options.down?.[instance.driver === "pi" ? "pi" : "claude"];
      return {
        instance,
        harness:
          why === undefined
            ? scripted(instance, queues, opened, crashes)
            : undefined,
        reason: why,
      };
    }),
  );
  const tasks = ManagedRuntime.make(SessionTasks.layer).runSync(
    Effect.map(SessionTasks, (it) => it),
  );
  const hub = Effect.runSync(PubSub.unbounded<LoopSignal>());
  const shared = Layer.mergeAll(
    Layer.succeed(HarnessResolver, resolver),
    Layer.succeed(LoopSignals, LoopSignals.of({ published: hub })),
  );
  const logged: string[] = [];
  const fleet = FleetStore.layer(fleetRootsAt(join(scratch, "fleet")));
  const base = Layer.mergeAll(
    TargetStores.layer.pipe(Layer.provideMerge(fleet)),
    McpCredentials.layer,
    McpCallCounter.layer,
    RunNarrations.layer,
    Layer.succeed(SessionTasks, tasks),
    shared,
    Logger.layer([
      Logger.make<unknown, void>((line) => {
        logged.push(
          Array.isArray(line.message)
            ? line.message.map(String).join(" ")
            : String(line.message),
        );
      }),
    ]),
  );
  const listener = ControlPlaneEndpoint.layer({
    tasks: Layer.succeed(SessionTasks, tasks),
    workers: shared as Layer.Layer<never>,
  });
  const runtime = ManagedRuntime.make(
    PlanSupervisor.layerWith({
      askTimeout: "500 millis",
      ...(options.evaluatorWait === undefined
        ? {}
        : { evaluatorWait: options.evaluatorWait }),
    }).pipe(
      Layer.provideMerge(endpoints),
      Layer.provideMerge(listener),
      Layer.provideMerge(base),
    ),
  );
  const onStore = <A, E>(
    body: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
  ): Promise<A> =>
    runtime.runPromise(
      Effect.flatMap(TargetStores, (stores) =>
        withTargetStore(stores, TARGET, body),
      ).pipe(Effect.orDie),
    );
  await runtime.runPromise(
    Effect.gen(function* () {
      const registry = yield* FleetStore;
      yield* registry.register({
        targetId: TARGET,
        name: TARGET,
        scopeNote: "SCOPE NOTE: the shop fixture only",
        workspacePath: workspace,
      });
      yield* registry.migrateFleet();
      yield* seedEveryTargetsTestAgents;
    }).pipe(Effect.orDie),
  );
  // What a page of the goal is told while a round runs.
  const signals: LoopSignal[] = [];
  runtime.runFork(
    Stream.runForEach(Stream.fromPubSub(hub), (signal) =>
      Effect.sync(() => signals.push(signal)),
    ),
  );
  await onStore((store) =>
    Effect.gen(function* () {
      yield* openStartedGoal(store, HOST, {
        operationId: "op-g",
        goalId: GOAL,
        title: "Check that a coupon applies once per order",
        endsOnFinding: false,
      });
      yield* store.addScopeEntry(HOST, {
        effect: "in",
        kind: "host",
        value: "shop.example",
        source: "operator",
      });
      const stored = yield* store.goalSettings(GOAL);
      yield* store.saveGoalSettings(
        GOAL,
        {
          ...stored.settings,
          plannerChain: stored.settings.plannerChain.map((agent) => ({
            ...agent,
            pill: options.main ?? ON_CLAUDE,
          })),
          fallbackMain:
            options.fallback === undefined ? ON_PI : options.fallback,
        },
        stored.version,
      );
    }),
  );
  const plan = <A, E>(
    body: (planner: PlanSupervisor["Service"]) => Effect.Effect<A, E>,
  ) => runtime.runPromise(Effect.flatMap(PlanSupervisor, body));
  const start = () =>
    plan((planner) =>
      planner.start({
        targetId: TARGET,
        goalId: GOAL,
        workspace,
        title: "bit planner: g",
      }),
    );
  const settled = async (roundId: string) => {
    for (let waited = 0; waited < 800; waited += 1) {
      const round = await onStore((store) => store.loadRound(roundId));
      if (round !== undefined && round.status !== "running")
        return {
          round,
          stages: (await onStore((store) => store.roundStages(roundId))).filter(
            (stage) => stage.kind !== "butler",
          ),
          goal: await onStore((store) => store.loadGoal(GOAL)),
        };
      await Bun.sleep(10);
    }
    throw new Error(`round ${roundId} did not settle: ${logged.join("\n")}`);
  };
  return {
    scratch,
    workspace,
    runtime,
    opened,
    crashes,
    logged,
    signals,
    onStore,
    plan,
    start,
    settled,
    /** Starts a round and waits for its end. */
    round: async () => settled((await start()).roundId),
    /** The one session a stage had, or its `nth`. */
    session: (stage: Stage, nth = 0): Agent => {
      const found = opened.filter((each) => each.stage === stage)[nth]?.agent;
      if (found === undefined) throw new Error(`no ${stage} session ${nth}`);
      return found;
    },
  };
};

export type FallbackWorld = Awaited<ReturnType<typeof fallbackWorld>>;

/* ── What the agents do ──────────────────────────────────────────────────────── */

let operation = 0;
export const intent = (agent: Agent, question: string) =>
  agent.call("create_exploration_intent", {
    operation_id: `op-${String((operation += 1))}`,
    question,
    anchor_observation_ids: [],
    nodes: [],
  });

export const conclude = (
  agent: Agent,
  disposition = "actionable",
  rationale = "The questions worth asking are open.",
  more: Record<string, unknown> = {},
) =>
  agent.call("record_round_disposition", { disposition, rationale, ...more });

/** Reads its task, opens a question, ends the round. */
export const plans =
  (question: string, last = "Done."): Play =>
  async (agent) => {
    await agent.call("read_task");
    await intent(agent, question);
    await conclude(agent);
    agent.say(last);
  };

export const says =
  (
    judgement: "refused" | "not_refused",
    what: string | null = null,
    quote: string | null = null,
  ): Play =>
  async (agent) => {
    await agent.call("judge_main_agent", { judgement, what, quote });
  };
