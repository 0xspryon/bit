/**
 * An intent's workers run whole for the fallback worker's tests (round workerfb1): the real
 * run supervisor, the real worker evaluator, the real MCP listener and a real SQLite file.
 * Only the models are scripted, by the planner's own kit (`plan/fallbackStageTestKit.ts`),
 * on its two harnesses: `claude` keeps no system prompt in its transcript, `pi` puts it first.
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GoalSettings, ModelPill } from "@bit/contracts";
import {
  Effect,
  Layer,
  Logger,
  ManagedRuntime,
  PubSub,
  type Duration,
} from "effect";

import { seedEveryTargetsTestAgents } from "../agent/testAgents";
import { SessionTasks } from "../agent/sessionTasks";
import { HarnessResolver } from "../harness/resolver";
import { ControlPlaneEndpoint } from "../http/controlPlane";
import { McpCredentials } from "../mcp/credentials";
import { McpCallCounter } from "../mcp/server";
import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { callerScopeOf, type ObservationStore } from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import {
  CLAUDE,
  GOAL,
  HOST,
  ON_CLAUDE,
  ON_PI,
  PI,
  TARGET,
  endpoints,
  queued,
  scripted,
  type Agent,
  type Play,
  type Plays,
  type ScriptedSession,
  type Stage,
} from "../plan/fallbackStageTestKit";
import { RunNarrations } from "./narration";
import { AttemptEnds, LoopSignals, type LoopSignal } from "./steering";
import { RunSupervisor } from "./supervisor";
import { workerChecksLayer } from "./workerCheck";

export const INTENT = "int_coupon";
export const QUESTION = "Does a coupon apply twice to one order?";

export interface WorkerWorldOptions {
  readonly worker?: ModelPill;
  /** `null`: the goal names none. */
  readonly fallback?: ModelPill | null;
  /** Workers suggested for the intent after the default one. */
  readonly more?: readonly ModelPill[];
  /** An instance whose harness is not ready, and why. */
  readonly down?: Partial<Record<"claude" | "pi", string>>;
  readonly evaluatorWait?: Duration.Input;
  /** The world this one follows: the same target after a restart of the server. */
  readonly after?: {
    readonly scratch: string;
    readonly kept: ReadonlyMap<string, Map<string, ScriptedSession>>;
  };
}

let operation = 0;
const op = () => `op-${String((operation += 1))}`;

export const workerWorld = async (
  plays: Plays,
  options: WorkerWorldOptions = {},
) => {
  const scratch =
    options.after?.scratch ??
    mkdtempSync(join(tmpdir(), "bit-fallback-worker-"));
  const workspace = join(scratch, "work");
  mkdirSync(workspace, { recursive: true });
  const opened: { readonly stage: Stage; readonly agent: Agent }[] = [];
  const crashes: unknown[] = [];
  const queues = queued(plays);
  // What each harness keeps of its sessions outlives bit's server.
  const kept =
    options.after?.kept ??
    new Map([CLAUDE, PI].map((each) => [each.driver as string, new Map()]));
  const resolver = HarnessResolver.fromEntries(
    ([CLAUDE, PI] as const).map((instance) => {
      const why = options.down?.[instance.driver === "pi" ? "pi" : "claude"];
      return {
        instance,
        harness:
          why === undefined
            ? scripted(
                instance,
                queues,
                opened,
                crashes,
                kept.get(instance.driver),
              )
            : undefined,
        reason: why,
      };
    }),
  );
  const tasks = ManagedRuntime.make(SessionTasks.layer).runSync(
    Effect.map(SessionTasks, (it) => it),
  );
  const ends = ManagedRuntime.make(AttemptEnds.layer).runSync(
    Effect.map(AttemptEnds, (it) => it),
  );
  const hub = Effect.runSync(PubSub.unbounded<LoopSignal>());
  const shared = Layer.mergeAll(
    Layer.succeed(HarnessResolver, resolver),
    Layer.succeed(LoopSignals, LoopSignals.of({ published: hub })),
    Layer.succeed(AttemptEnds, ends),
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
            ? line.message
                .map((each) =>
                  typeof each === "string" ? each : Bun.inspect(each),
                )
                .join(" ")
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
    RunSupervisor.layerWith({
      askTimeout: "500 millis",
      summaryTimeout: "500 millis",
      endGrace: "50 millis",
    }).pipe(
      Layer.provide(
        workerChecksLayer(
          options.evaluatorWait === undefined
            ? undefined
            : { wait: options.evaluatorWait },
        ),
      ),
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
  /** Saves the goal's settings with these changes. */
  const settings = (change: Partial<GoalSettings>) =>
    onStore((store) =>
      Effect.gen(function* () {
        const stored = yield* store.goalSettings(GOAL);
        yield* store.saveGoalSettings(
          GOAL,
          { ...stored.settings, ...change },
          stored.version,
        );
      }),
    );
  if (options.after === undefined) {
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
        yield* store.addIntent(HOST, {
          operationId: "op-i",
          goalId: GOAL,
          intentId: INTENT,
          question: QUESTION,
          anchorObservationIds: [],
          addressesDimension: null,
        });
        for (const pill of options.more ?? [])
          yield* store.suggestWorker(HOST, INTENT, {
            definitionId: "worker",
            pill,
            from: "operator",
            stage: null,
          });
      }),
    );
    await settings({
      defaultWorker: {
        definitionId: "worker",
        pill: options.worker ?? ON_CLAUDE,
      },
      fallbackWorker:
        options.fallback === null
          ? null
          : { definitionId: "worker", pill: options.fallback ?? ON_PI },
    });
  }
  const supervise = <A, E>(
    body: (supervisor: RunSupervisor["Service"]) => Effect.Effect<A, E>,
  ) => runtime.runPromise(Effect.flatMap(RunSupervisor, body));
  const placement = { workspace, title: "bit: shop" };
  const start = () =>
    supervise((supervisor) =>
      supervisor.start({ targetId: TARGET, intentId: INTENT, ...placement }),
    );
  const read = () =>
    onStore((store) =>
      Effect.all({
        intent: store.intent(INTENT),
        attempts: store.attemptsForIntent(INTENT),
        events: Effect.map(store.eventsAfter(0, 500), (events) =>
          events.map((event) => ({
            kind: event.kind,
            payload: event.payload as Record<string, unknown>,
          })),
        ),
      }),
    );
  const until = async <A>(
    what: string,
    is: () => Promise<A | undefined> | A | undefined,
  ): Promise<A> => {
    for (let waited = 0; waited < 800; waited += 1) {
      const found = await is();
      if (found !== undefined) return found;
      await Bun.sleep(10);
    }
    throw new Error(
      `${what} did not happen: ${crashes.map(String).join("\n")}\n${logged.join("\n")}`,
    );
  };
  /** Waits until the chain is over: nothing holds the intent and nothing runs. */
  const over = async () => {
    const ended = await until("the chain's end", async () => {
      const now = await read();
      return now.intent !== undefined &&
        now.intent.status !== "claimed" &&
        now.attempts.length > 0 &&
        now.attempts.every((each) => each.status !== "running")
        ? now
        : undefined;
    });
    return {
      ...ended,
      intent: ended.intent as NonNullable<typeof ended.intent>,
    };
  };
  /** The attempt a worker's session runs, as the store knows its caller. */
  const callerOf = async (agent: Agent) => {
    const { attempts } = await read();
    const row = attempts.find(
      (each) => each.harness_session_id === agent.sessionId,
    );
    if (row === undefined) throw new Error("no attempt runs this session");
    return {
      _tag: "attempt" as const,
      callerScope: callerScopeOf({
        _tag: "attempt",
        targetId: TARGET,
        attemptId: row.id,
      }),
      targetId: TARGET,
      intentId: row.intent_id,
      attemptId: row.id,
      harnessSessionId: agent.sessionId,
      workerId: row.worker_id,
      attemptFence: row.write_fence,
    };
  };
  return {
    scratch,
    kept,
    workspace,
    placement,
    runtime,
    opened,
    crashes,
    logged,
    onStore,
    settings,
    supervise,
    start,
    read,
    until,
    over,
    /** Runs the intent's chain to its end. */
    run: async () => {
      await start();
      return over();
    },
    /** One observation of a worker, written as the attempt its session runs. */
    records: async (
      agent: Agent,
      outcome: "positive" | "negative" | "inconclusive",
      testedClaim = "A coupon applies twice to one order.",
    ) => {
      const caller = await callerOf(agent);
      return onStore((store) =>
        store.recordObservation(
          caller,
          multiCaseInput({
            operationId: op(),
            outcome,
            testedClaim,
            addressesDimensions: [],
          }),
        ),
      );
    },
    /** A positive of a worker's that triage could not check yet: its triage's id. */
    claims: async (agent: Agent) => {
      const caller = await callerOf(agent);
      return onStore((store) =>
        Effect.gen(function* () {
          const begun = yield* store.beginTriage(
            caller,
            multiCaseInput({
              operationId: op(),
              outcome: "positive",
              testedClaim: "A coupon applies twice to one order.",
              addressesDimensions: [],
              requests: [{ caidoId: "185", kind: "sent", identifies: "fixed" }],
            }),
          );
          if (begun._tag !== "started")
            return yield* Effect.die(new Error(`triage: ${begun._tag}`));
          yield* store.settleTriage(begun.triageId, {
            status: "pending",
            cause: "timed_out",
            reason: "It took too long.",
          });
          return begun.triageId;
        }),
      );
    },
    session: (stage: Stage, nth = 0): Agent => {
      const found = opened.filter((each) => each.stage === stage)[nth]?.agent;
      if (found === undefined) throw new Error(`no ${stage} session ${nth}`);
      return found;
    },
    count: (stage: Stage) =>
      opened.filter((each) => each.stage === stage).length,
  };
};

export type WorkerWorld = Awaited<ReturnType<typeof workerWorld>>;

/* ── What the agents do ──────────────────────────────────────────────────────── */

export const ends = (
  agent: Agent,
  verdict: "positive" | "negative" | "inconclusive",
  reason: string,
  more: Record<string, unknown> = {},
) =>
  agent.call("end_attempt", {
    operation_id: op(),
    verdict,
    reason,
    handoff_summary: `SUMMARY: ${reason}`,
    ...more,
  });

const taken = (answer: { readonly failed: boolean; readonly text: string }) => {
  if (answer.failed) throw new Error(answer.text);
};

const tasksRead = new WeakMap<Agent, string>();
/** What `read_task` told a worker that {@link answers} played. */
export const taskOf = (agent: Agent): string => tasksRead.get(agent) ?? "";

/** Reads its task, says something, ends its attempt. */
export const answers =
  (
    verdict: "negative" | "inconclusive",
    reason: string,
    more: Record<string, unknown> = {},
  ): Play =>
  async (agent) => {
    const task = await agent.call("read_task");
    taken(task);
    tasksRead.set(agent, task.text);
    agent.say(reason);
    taken(await ends(agent, verdict, reason, more));
  };

/** A filter takes its answer before it wrote a word, and again after bit's reminder. */
export const stoppedAtOnce =
  (words = "The filter stopped it."): Play =>
  (agent) => {
    const stop = (): void => agent.stopped(words, agent.on === "pi");
    agent.onceMore(stop);
    stop();
  };

/** The worker evaluator's answer. */
export const judges =
  (
    judgement: "refused" | "not_refused",
    what: string | null = null,
    quote: string | null = null,
  ): Play =>
  async (agent) => {
    taken(await agent.call("judge_worker", { judgement, what, quote }));
  };
