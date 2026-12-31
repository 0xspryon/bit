/**
 * What the worker-chain test files share (Follow-ups K: `workerChain.test.ts` split by what
 * it tests): the scripted harness, a world of a real run supervisor and target store, and
 * the helpers more than one file uses. Moved here unchanged.
 */
import { PlacementGuide } from "../mcp/placementGuide";
import { SessionTasks } from "../agent/sessionTasks";
import { seedEveryTargetsTestAgents } from "../agent/testAgents";
import { type InconclusiveReason } from "@bit/contracts";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Deferred,
  type Duration,
  Effect,
  Layer,
  ManagedRuntime,
  PubSub,
  Redacted,
  Stream,
} from "effect";
import {
  AgentHarness,
  type HarnessNarration,
  type MessageEntry,
  type PromptDelivery,
  type TerminalOutcome,
} from "../harness/agentHarness";
import { HarnessTransportError } from "../harness/errors";
import { intentViewsOf } from "../http/intentViews";
import { HarnessResolver } from "../harness/resolver";
import { stubHarness } from "../harness/stubHarness";
import { McpCredentials } from "../mcp/credentials";
import { FleetStore, fleetRootsAt } from "../persistence/fleet";
import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import { callerScopeOf, ObservationStore } from "../persistence/store";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import { BitSkills } from "../skills/skillStore";
import { RunNarrations } from "./narration";
import {
  AttemptEnds,
  AttemptSettlements,
  LoopSignals,
  type LoopSignal,
} from "./steering";
import { GoalWindDowns } from "../plan/goalWindDown";
import { PlanSupervisor } from "../plan/planSupervisor";
import { WindDownWindow } from "./windDownWindow";
import { RunSupervisor, WorkerEndpoints, type RunInput } from "./supervisor";

export const directories: string[] = [];

/** bit's skill folders are read-only (`skills/skillStore.ts`): writable again, to remove. */
const unlockSkills = (path: string): void => {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info === undefined || info.isSymbolicLink()) return;
  chmodSync(path, info.isDirectory() ? 0o755 : 0o644);
  if (info.isDirectory())
    for (const name of readdirSync(path)) unlockSkills(join(path, name));
};

/** Each world's folders, removed after every test of a file that registers it. */
export const removeTestDirectories = (): void => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory === undefined) continue;
    for (const folder of ["skills", "target-skills"])
      unlockSkills(join(directory, "fleet", folder));
    rmSync(directory, { recursive: true, force: true });
  }
};

export const TARGET = "shop";

/* ── The scripted harness ────────────────────────────────────────────────────── */

interface FakeSession {
  readonly id: string;
  readonly prompts: { text: string; delivery: PromptDelivery | undefined }[];
  /** Released by the test: the attempt's own turn is over. A reopen gives it a new one. */
  main: Deferred.Deferred<void>;
  /** Each open of it with `resume` (bug-forge C4): the model and directory it was given. */
  readonly reopens: { model: string; directory: string }[];
  /** Every model it was opened on, in order. */
  readonly models: string[];
  /**
   * The skills each open of it was handed (findings loop F3): each skill's name and the
   * `SKILL.md` text its folder held at that moment, read as a harness would.
   */
  readonly skills: { name: string; text: string }[][];
  outcome: TerminalOutcome;
  summary: string;
  summaryHangs: boolean;
  toolCalls: string[];
  /** What `createSession` was handed as its system prompt (goal port slice F). */
  systemPrompt: string | undefined;
  /** What `createSession` was handed as its directory: its cwd (goal port W1). */
  directory: string | undefined;
  /**
   * A call the harness reports as returned (aborted) when the session is interrupted, as Pi
   * does when its process is ended (bug-forge B fix 1, live).
   */
  abortOnInterrupt?: string | undefined;
  /**
   * A read a compaction cut (bug-forge E, C4 review 2 L3): the whole read failed, so the
   * harness answers from a summary made at this time, then one reply after it — no mark.
   */
  cutAt?: number | undefined;
  /** Its answer to a wind-down request (slice 6d), or none when `windDownSilent`. */
  windDownAnswer: string;
  windDownSilent: boolean;
  /** Its narration, as a test emits it (slice 6d: a tool call in flight at a force-stop). */
  readonly events: PubSub.PubSub<HarnessNarration>;
  /**
   * Whether an interrupt ends its running turn, as both real harnesses' Stop does (bug-forge
   * C3 fix 1, M1). Off by default: most tests release the turn themselves.
   */
  interruptEndsTurn: boolean;
  /** When it was interrupted, each time. */
  readonly interrupts: number[];
  /** How many times the run waited for its turn to end (bug-forge C3 fix 2, R2-06). */
  waits: number;
  /** An error the harness recorded on the opening turn's reply (bug-forge C4 fix 1, L1). */
  firstError?: string | undefined;
}

export const entry = (
  type: string,
  text: string,
  parts: MessageEntry["parts"] = [],
): MessageEntry => ({
  type,
  text,
  error: undefined,
  parts,
  model: undefined,
  at: undefined,
});

const fakeHarness = () => {
  const sessions = new Map<string, FakeSession>();
  const ended: string[] = [];
  const wholeReads: boolean[] = [];
  const created: string[] = [];
  const bearers: string[] = [];
  let minted = 0;
  // Unique per process, as real session ids are: a second world must not mint the first's.
  const prefix = Math.random().toString(36).slice(2, 8);
  let refuseSteers = false;
  // Fix 2's knobs: a start that fails after its row is written, at session create or at
  // the MCP registration, and a settlement read parked between a turn's end and the chain.
  const knobs: {
    failCreate: boolean;
    failRegister: boolean;
    parkStatus: Deferred.Deferred<void> | undefined;
    statusParked: Deferred.Deferred<void>;
    // Fix 3 (the review's seams): a session create that dies, or that parks once.
    dieCreate: boolean;
    parkCreate: Deferred.Deferred<void> | undefined;
    createParked: Deferred.Deferred<void>;
    // 5a review 4, L3: a session end that parks, as a slow harness's would.
    parkEnd: Deferred.Deferred<void> | undefined;
    endParked: Deferred.Deferred<void>;
    // Slice 6a fix 2: a goal agent's message to a worker that parks once in delivery, so an
    // Approve once can be held between its claim and its record.
    parkPrompt: Deferred.Deferred<void> | undefined;
    promptParked: Deferred.Deferred<void>;
    /** Which bit message `parkPrompt` parks (goal port W1: a planner's stop message too). */
    parkPromptKind: string;
    // Slice 6b: a goal agent's message to a worker whose delivery dies (a bug in a seam).
    diePrompt: boolean;
    // Bug-forge C3: what the scripted worker does when a message reaches it (it calls
    // end_attempt in answer to the reminder), before the prompt is answered.
    onPrompt: ((text: string) => Promise<void>) | undefined;
    /**
     * Bug-forge C4: whether a session it holds says where it resolves it — its directory — so
     * Resume can reopen it; and a directory to report instead (another folder), or a session
     * it no longer holds.
     */
    reopenable: boolean;
    reportDirectory: string | undefined;
    forgotten: Set<string>;
    /**
     * PC fix 2 (R2-3): a message with a slot — one of bit's own — is held back, as a driver
     * holds it after a Stop of the turn: nothing is recorded, and the answer is
     * `delivered: false`.
     */
    holdSlots: boolean;
  } = {
    failCreate: false,
    failRegister: false,
    parkStatus: undefined,
    statusParked: Deferred.makeUnsafe<void>(),
    dieCreate: false,
    parkCreate: undefined,
    createParked: Deferred.makeUnsafe<void>(),
    parkEnd: undefined,
    endParked: Deferred.makeUnsafe<void>(),
    parkPrompt: undefined,
    promptParked: Deferred.makeUnsafe<void>(),
    parkPromptKind: "goal-agent-message",
    diePrompt: false,
    onPrompt: undefined,
    reopenable: false,
    reportDirectory: undefined,
    forgotten: new Set(),
    holdSlots: false,
  };
  const outage = (operation: string) =>
    new HarnessTransportError({
      operation,
      status: undefined,
      tag: "TestError",
      detail: "connection refused",
      cause: undefined,
    });
  const session = (id: string): FakeSession => {
    const held = sessions.get(id);
    if (held !== undefined) return held;
    const made: FakeSession = {
      id,
      prompts: [],
      main: Deferred.makeUnsafe<void>(),
      outcome: "succeeded",
      summary: `Summary from ${id}: tried GET /a, saw 200.`,
      summaryHangs: false,
      toolCalls: [],
      systemPrompt: undefined,
      directory: undefined,
      windDownAnswer: `Wound down ${id}: recorded obs-1; next, try GET /b.`,
      windDownSilent: false,
      events: Effect.runSync(PubSub.unbounded<HarnessNarration>()),
      interruptEndsTurn: false,
      interrupts: [],
      waits: 0,
      reopens: [],
      models: [],
      skills: [],
    };
    sessions.set(id, made);
    return made;
  };
  const harness = stubHarness({
    newSessionId: () => {
      minted += 1;
      return `ses_${prefix}_${String(minted)}`;
    },
    createSession: (input) =>
      Effect.suspend(() => {
        if (knobs.failCreate) return Effect.fail(outage("session.create"));
        if (knobs.dieCreate)
          return Effect.die(new Error("a bug in createSession"));
        const make = Effect.sync(() => {
          const id = input.resume ?? input.sessionId ?? "ses_unnamed";
          const held = session(id);
          if (input.resume !== undefined) {
            // A reopen (bug-forge C4): the same conversation, a new turn to wait on.
            held.main = Deferred.makeUnsafe<void>();
            held.outcome = "succeeded";
            held.reopens.push({
              model: input.model,
              directory: input.directory,
            });
          }
          held.models.push(input.model);
          held.skills.push(
            (input.skills ?? []).map((skill) => ({
              name: skill.name,
              text: readFileSync(join(skill.skillDir, "SKILL.md"), "utf8"),
            })),
          );
          held.systemPrompt = input.systemPrompt;
          held.directory = input.directory;
          created.push(id);
          return { id };
        });
        const park = knobs.parkCreate;
        if (park === undefined) return make;
        knobs.parkCreate = undefined;
        return Effect.andThen(
          Effect.andThen(
            Deferred.succeed(knobs.createParked, undefined),
            Deferred.await(park),
          ),
          make,
        );
      }),
    registerMcpServer: (_id, _name, config) =>
      Effect.suspend(() => {
        if (knobs.failRegister) return Effect.fail(outage("mcp.add"));
        return Effect.void;
      }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            bearers.push(
              Redacted.value(
                config.headers["authorization"] ?? Redacted.make(""),
              ).replace(/^Bearer /, ""),
            );
          }),
        ),
      ),
    prompt: (id, text, delivery) =>
      Effect.suspend(() => {
        if (
          refuseSteers &&
          delivery?._tag === "steer" &&
          delivery.urgency === "preemptive"
        ) {
          return Effect.fail(
            new HarnessTransportError({
              operation: "session.prompt",
              status: undefined,
              tag: "TestError",
              detail: "the harness would not take it",
              cause: undefined,
            }),
          );
        }
        if (knobs.diePrompt && text.includes('kind="goal-agent-message"'))
          return Effect.die(new Error("the delivery seam broke"));
        if (
          knobs.holdSlots &&
          delivery?._tag === "steer" &&
          delivery.slot !== undefined
        )
          return Effect.succeed({ delivered: false });
        const hook = knobs.onPrompt;
        const take = Effect.andThen(
          Effect.sync(() => {
            session(id).prompts.push({ text, delivery });
          }),
          Effect.promise(async () => {
            await hook?.(text);
            return { delivered: true };
          }),
        );
        const park = knobs.parkPrompt;
        if (
          park === undefined ||
          !text.includes(`kind="${knobs.parkPromptKind}"`)
        )
          return take;
        knobs.parkPrompt = undefined;
        return Effect.andThen(
          Effect.andThen(
            Deferred.succeed(knobs.promptParked, undefined),
            Deferred.await(park),
          ),
          take,
        );
      }),
    waitForIdle: (id) =>
      Effect.suspend(() => {
        const held = session(id);
        held.waits += 1;
        const summaryAsked = held.prompts.some((prompt) =>
          prompt.text.includes('kind="handoff-summary-request"'),
        );
        if (summaryAsked && held.summaryHangs) return Effect.never;
        return Deferred.await(held.main);
      }),
    sessionStatus: (id) =>
      Effect.gen(function* () {
        const park = knobs.parkStatus;
        if (park !== undefined) {
          yield* Deferred.succeed(knobs.statusParked, undefined);
          yield* Deferred.await(park);
        }
        return { activity: "idle" as const, outcome: session(id).outcome };
      }),
    messages: (id, read) =>
      Effect.sync(() => {
        wholeReads.push(read?.wholeSession === true);
        const held = session(id);
        if (held.cutAt !== undefined)
          return [
            {
              ...entry(
                "user",
                "This session is being continued from a previous conversation.",
              ),
              marker: "compacted",
              at: held.cutAt,
            },
            entry("assistant", "AFTER-THE-COMPACTION"),
          ];
        const entries: MessageEntry[] = [];
        held.prompts.forEach((prompt, index) => {
          entries.push(entry("user", prompt.text));
          if (index === 0) {
            entries.push(
              entry(
                "assistant",
                "",
                held.toolCalls.map((call, n) => ({
                  _tag: "toolCall" as const,
                  callId: `c${String(n)}`,
                  tool: "http_request",
                  input: JSON.stringify({ request: call }),
                })),
              ),
            );
            entries.push({
              ...entry("assistant", "I tried what I could."),
              // The opening turn's error, when a test gives it one (C4 fix 1, L1).
              error: held.firstError,
            });
          }
          if (prompt.text.includes('kind="handoff-summary-request"'))
            entries.push(entry("assistant", held.summary));
          if (
            prompt.text.includes('kind="wind-down-request"') &&
            !held.windDownSilent
          )
            entries.push(entry("assistant", held.windDownAnswer));
        });
        return entries;
      }),
    // Like both harnesses: a turn it interrupted ends `interrupted`.
    interruptSession: (id) =>
      Effect.gen(function* () {
        const held = session(id);
        held.outcome = "interrupted";
        held.interrupts.push(Date.now());
        if (held.interruptEndsTurn)
          yield* Deferred.succeed(held.main, undefined);
        if (held.abortOnInterrupt !== undefined) {
          yield* PubSub.publish(held.events, {
            type: "test",
            sequence: undefined,
            at: Date.now(),
            outcome: undefined,
            detail: {
              _tag: "toolResult",
              callId: held.abortOnInterrupt,
              tool: "Bash",
              output: "aborted",
              failed: true,
            },
          });
          yield* Effect.sleep("30 millis");
        }
        return true;
      }),
    endSession: (ref) => {
      const park = knobs.parkEnd;
      const end = Effect.sync(() => {
        ended.push(ref.id);
      });
      if (park === undefined) return end;
      knobs.parkEnd = undefined;
      return Effect.andThen(
        Effect.andThen(
          Deferred.succeed(knobs.endParked, undefined),
          Deferred.await(park),
        ),
        end,
      );
    },
    sessionEvents: (id) => Stream.fromPubSub(session(id).events),
    sessionContinuation: (id) =>
      Effect.sync(() => {
        const held = sessions.get(id);
        if (held === undefined || knobs.forgotten.has(id))
          return {
            _tag: "unresumable" as const,
            // A harness's own sentence, with its full stop (Follow-ups F review 1, n3).
            detail: `the scripted harness holds no session ${id}: its file is gone.`,
          };
        return {
          _tag: "resumable" as const,
          directory: knobs.reopenable
            ? (knobs.reportDirectory ?? held.directory)
            : undefined,
          detail: "the scripted harness still holds this session",
        };
      }),
  });
  return {
    harness,
    session,
    ended,
    /** Whether each transcript read asked for the whole session (C4 fix 1, M1). */
    wholeReads,
    created,
    bearers,
    refuseSteers: (value: boolean) => {
      refuseSteers = value;
    },
    knobs,
  };
};

/* ── The world ───────────────────────────────────────────────────────────────── */

/**
 * A park on the control plane's URLs (fix 3, the review's seam): the `armed`-th read parks
 * until released. `begin` reads them first, so this holds a chain step just before it claims
 * for the next worker.
 */
export const urlsPark: {
  armed: number;
  park: Deferred.Deferred<void> | undefined;
  parked: Deferred.Deferred<void>;
} = { armed: 0, park: undefined, parked: Deferred.makeUnsafe<void>() };

export const parkUrls = (armed: number) => {
  const park = Deferred.makeUnsafe<void>();
  urlsPark.park = park;
  urlsPark.parked = Deferred.makeUnsafe<void>();
  urlsPark.armed = armed;
  return park;
};

export const newWorld = (
  root?: string,
  /** The goals' wind-down (slice 6d): its window and how often it looks again. */
  windDown: { readonly windowMs: number; readonly tickMs: number } = {
    windowMs: 60_000,
    tickMs: 25,
  },
  /** How long a worker keeps its turn after end_attempt (bug-forge C3 fix 1, M1). */
  endGrace: Duration.Input = "300 millis",
  /**
   * The wind-down window the supervisor runs for an attempt it winds down for its own
   * compactions (findings loop PC); the operator's five minutes when not given.
   */
  compactionWindowMs?: number,
) => {
  const base =
    root ??
    (() => {
      const directory = mkdtempSync(join(tmpdir(), "bit-chain-"));
      directories.push(directory);
      return directory;
    })();
  const fleet = FleetStore.layer(fleetRootsAt(join(base, "fleet")));
  const stores = TargetStores.layer.pipe(Layer.provide(fleet));
  const fake = fakeHarness();
  const layer = Layer.mergeAll(
    fleet,
    stores,
    McpCredentials.layer,
    RunNarrations.layer,
    RunSupervisor.layerWith({
      askTimeout: "2 seconds",
      summaryTimeout: "2 seconds",
      endGrace,
      // A taken operator message's hold (bug-forge C3 fix 2, L1), short for a suite.
      takenHoldMs: 300,
    }).pipe(
      Layer.provide(HarnessResolver.single),
      Layer.provide(Layer.succeed(AgentHarness, fake.harness)),
      // bit's skills on disk, as the server provides them (findings loop F3): a worker's
      // session is handed real folders under this world's data root.
      Layer.provide(BitSkills.layer(join(base, "fleet", "skills"))),
      Layer.provide(
        compactionWindowMs === undefined
          ? Layer.empty
          : Layer.succeed(WindDownWindow, compactionWindowMs),
      ),
    ),
  ).pipe(
    Layer.provideMerge(stores),
    Layer.provideMerge(McpCredentials.layer),
    Layer.provideMerge(RunNarrations.layer),
    // Settled attempts announced (slice 6a fix 1), as the server wires it.
    Layer.provideMerge(AttemptSettlements.layer),
    // Committed ends announced (bug-forge C3 fix 2, M1): `announceEnd` publishes as the
    // worker endpoint's end_attempt does.
    Layer.provideMerge(AttemptEnds.layer),
    // What the goal loop would hear (goal port D1): `heard` records it.
    Layer.provideMerge(LoopSignals.layer),
    // Every live session's task (goal port slice F): what bit_read_task answers.
    Layer.provideMerge(SessionTasks.layer),
    // The placement guide's guided set (placement guide round): the supervisor re-arms it.
    Layer.provideMerge(PlacementGuide.layer),
    Layer.provideMerge(
      Layer.succeed(
        WorkerEndpoints,
        WorkerEndpoints.of({
          urls: Effect.suspend(() => {
            if (urlsPark.park !== undefined && urlsPark.armed > 0) {
              urlsPark.armed -= 1;
              if (urlsPark.armed === 0) {
                const park = urlsPark.park;
                urlsPark.park = undefined;
                return Effect.andThen(
                  Deferred.succeed(urlsPark.parked, undefined),
                  Deferred.await(park),
                );
              }
            }
            return Effect.void;
          }).pipe(
            Effect.as({
              mcp: "http://127.0.0.1:9/api/v1/mcp",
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
          ),
        }),
      ),
    ),
  );
  // The goals' wind-down on top (slice 6d), over this world's supervisor and a planner that
  // runs no round.
  const runtime = ManagedRuntime.make(
    GoalWindDowns.layer(windDown).pipe(
      Layer.provide(
        Layer.succeed(
          PlanSupervisor,
          PlanSupervisor.of({
            start: () => Effect.die(new Error("no rounds in this world")),
            stop: () => Effect.die(new Error("no rounds in this world")),
            steer: () => Effect.succeed({ _tag: "noLiveRound" as const }),
            running: Effect.succeed([]),
            windDown: () => Effect.succeed(undefined),
            forceStop: () => Effect.void,
            stopButler: () => Effect.die(new Error("no rounds in this world")),
          }),
        ),
      ),
      Layer.provideMerge(layer),
    ),
  );
  /** Every loop signal the supervisor announced, in order (goal port D1). */
  const heard: LoopSignal[] = [];
  runtime.runFork(
    Effect.scoped(
      Effect.flatMap(LoopSignals, (signals) =>
        Effect.flatMap(PubSub.subscribe(signals.published), (subscription) =>
          Effect.forever(
            Effect.flatMap(PubSub.take(subscription), (signal) =>
              Effect.sync(() => {
                heard.push(signal);
              }),
            ),
          ),
        ),
      ),
    ),
  );
  const workspace = join(base, "work");
  mkdirSync(workspace, { recursive: true });
  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      FleetStore | TargetStores | McpCredentials | RunSupervisor | GoalWindDowns
    >,
  ) => runtime.runPromise(effect);
  /** What an attempt's worker reads through bit_read_task: the prompt and its briefing. */
  const briefing = async (attemptId: string, harnessSessionId: string) =>
    `${fake.session(harnessSessionId).prompts[0]?.text ?? ""}\n${await runtime.runPromise(
      Effect.flatMap(SessionTasks, (tasks) =>
        Effect.map(tasks.read(`attempt:${attemptId}`), (read) =>
          String(read.task["briefing"] ?? ""),
        ),
      ),
    )}`;
  return { base, runtime, run, fake, workspace, briefing, heard };
};

export type World = ReturnType<typeof newWorld>;

export const onStore = <A, E>(
  world: World,
  use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
) =>
  world.run(
    Effect.flatMap(TargetStores, (stores) =>
      withTargetStore(stores, TARGET, use),
    ).pipe(Effect.orDie),
  );

/** A target, a goal and an intent whose chain is the default worker then `extra` more. */
export const seed = async (world: World, extra = 1, goalId = "goal-1") => {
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
  const intentId = `int-${goalId}`;
  await onStore(world, (store) =>
    Effect.gen(function* () {
      const host = { callerScope: `${TARGET}/operator`, targetId: TARGET };
      yield* openStartedGoal(store, host, {
        operationId: `op-${goalId}`,
        goalId,
        title: "Coupons are single use.",
      });
      yield* store.addIntent(host, {
        operationId: `op-${intentId}`,
        goalId,
        intentId,
        question: "Can SAVE10 be redeemed twice?",
        anchorObservationIds: [],
        addressesDimension: null,
      });
      for (let index = 0; index < extra; index += 1) {
        yield* store.suggestWorker(host, intentId, {
          definitionId: "worker",
          pill: {
            harness: null,
            model: `model-${String(index + 2)}`,
            thinking: null,
          },
          from: "operator",
          stage: null,
        });
      }
    }),
  );
  return intentId;
};

export const input = (world: World, intentId: string): RunInput => ({
  targetId: TARGET,
  intentId,
  workspace: world.workspace,
  title: "bit: shop",
});

/** Records one observation under a running attempt, as its worker would. */
export const observe = (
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

export const attemptsOf = (world: World, intentId: string) =>
  onStore(world, (store) => store.attemptsForIntent(intentId));

export const intentOf = (world: World, intentId: string) =>
  onStore(world, (store) => store.intent(intentId));

/** Polls until `ready` holds, up to two seconds. */
export const until = async <A>(
  read: () => Promise<A>,
  ready: (value: A) => boolean,
): Promise<A> => {
  const deadline = Date.now() + 4_000;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting: ${JSON.stringify(value)}`);
    await Bun.sleep(20);
  }
};

export const release = (world: World, sessionId: string) =>
  Effect.runPromise(
    Deferred.succeed(world.fake.session(sessionId).main, undefined),
  );

/* ── The pure parts ──────────────────────────────────────────────────────────── */

/** The worker credential's fields for a started attempt, as its endpoint would mint them. */
export const callerOf = (world: World, attemptId: string) =>
  onStore(world, (store) =>
    Effect.gen(function* () {
      const row = yield* store.loadAttempt(attemptId, TARGET);
      if (row === undefined) throw new Error(`no attempt ${attemptId}`);
      return {
        _tag: "attempt" as const,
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
      };
    }),
  );

/* ── The chain, through the supervisor ───────────────────────────────────────── */

/**
 * Findings loop F4: a positive nobody has checked holds its intent open. The claim is
 * written as the worker's `record_observation` would — begun, then settled pending — and
 * decided later as the operator's card or a re-triage does.
 */
export const pendingPositive = (world: World, attemptId: string) =>
  onStore(world, (store) =>
    Effect.gen(function* () {
      const row = yield* store.loadAttempt(attemptId, TARGET);
      if (row === undefined) throw new Error(`no attempt ${attemptId}`);
      const begun = yield* store.beginTriage(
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
        multiCaseInput({
          operationId: `obs-${attemptId}`,
          outcome: "positive",
          requests: [{ caidoId: "5010", kind: "sent" }],
        }),
      );
      if (begun._tag !== "started")
        throw new Error(`expected a started claim, got ${begun._tag}`);
      yield* store.settleTriage(begun.triageId, {
        status: "pending",
        cause: "proxy_unreachable",
        reason: "The proxy MCP did not answer.",
      });
      return begun.triageId;
    }),
  );

/** Waits until worker 1's handoff summary is being taken. */
export const inHandoff = (world: World, attemptId: string) =>
  until(
    () => onStore(world, (store) => store.loadAttempt(attemptId, TARGET)),
    (row) => row?.handoff_state === "pending",
  );

export const historyOf = async (world: World, intentId: string) => {
  const views = await onStore(world, (store) =>
    Effect.flatMap(store.intent(intentId), (intent) =>
      intentViewsOf(store, intent === undefined ? [] : [intent]),
    ),
  );
  return views[0]?.history.map((line) => line.text) ?? [];
};

export const runningOf = (world: World) =>
  world.run(Effect.flatMap(RunSupervisor, (s) => s.running));

export const startsIn = async (world: World, intentId: string) =>
  world.run(
    Effect.flatMap(RunSupervisor, (s) =>
      Effect.result(s.start(input(world, intentId))),
    ),
  );

/* ── Pause, End and finishing a goal: the wind-down (slice 6d, bug-forge B) ───── */

export const HOST = { callerScope: `${TARGET}/operator`, targetId: TARGET };

export const pauseGoal = (world: World, paused = true) =>
  onStore(world, (store) =>
    Effect.asVoid(store.setGoalPaused(HOST, "goal-1", paused)),
  );

export const askWindDown = (world: World, attemptId: string) =>
  world.run(
    Effect.flatMap(RunSupervisor, (runs) =>
      runs.windDown({
        targetId: TARGET,
        goalId: "goal-1",
        attemptId,
        why: "paused",
        minutes: 5,
      }),
    ),
  );

export const eventsOf = (world: World, intentId: string) =>
  onStore(world, (store) => store.intentEvents(intentId));

/** A narration entry for the scripted session: a tool call, or its result. */
export const narrate = (
  world: World,
  sessionId: string,
  detail: HarnessNarration["detail"],
) =>
  Effect.runPromise(
    PubSub.publish(world.fake.session(sessionId).events, {
      type: "test",
      sequence: undefined,
      at: Date.now(),
      outcome: undefined,
      detail,
    }),
  );

/* ── end_attempt (bug-forge C3, A12 W4) ──────────────────────────────────────── */

/** The worker of a running attempt calls end_attempt, through the store as the tool does. */
export const endIt = (
  world: World,
  attemptId: string,
  input: {
    readonly operationId?: string;
    readonly verdict?: "positive" | "negative" | "inconclusive" | null;
    /**
     * Why an inconclusive verdict is inconclusive (findings loop F1). Left out, an
     * inconclusive end names `out_of_time`, so a test about something else stays valid;
     * `null` sends none, for the tests of the pairing rule.
     */
    readonly inconclusiveReason?: InconclusiveReason | null;
    readonly reason?: string;
    readonly handoffSummary?: string | null;
    /** The constraint a `constraint_prohibited` end cites (surface tree ST3b-2). */
    readonly constraintId?: string;
  },
) =>
  world.run(
    Effect.flatMap(TargetStores, (stores) =>
      withTargetStore(stores, TARGET, (store) =>
        Effect.gen(function* () {
          const row = yield* store.loadAttempt(attemptId, TARGET);
          if (row === undefined) throw new Error(`no attempt ${attemptId}`);
          return yield* Effect.result(
            store.recordAttemptEnd(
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
                operationId: input.operationId ?? `end-${attemptId}`,
                ...(input.verdict === undefined
                  ? {}
                  : { verdict: input.verdict }),
                ...(input.inconclusiveReason === null
                  ? {}
                  : input.inconclusiveReason !== undefined
                    ? { inconclusiveReason: input.inconclusiveReason }
                    : input.verdict === "inconclusive"
                      ? { inconclusiveReason: "out_of_time" as const }
                      : {}),
                reason: input.reason ?? "Twelve routes refuse it; two do not.",
                ...(input.constraintId === undefined
                  ? {}
                  : { constraintId: input.constraintId }),
                ...(input.handoffSummary === undefined
                  ? {}
                  : { handoffSummary: input.handoffSummary }),
              },
            ),
          );
        }),
      ),
    ).pipe(Effect.orDie),
  );

export const SUMMARY =
  "Tried GET /api/v2/export with an altered token: 200. Next: no token.";

export const stillHeld = (world: World, attemptId: string) =>
  world.run(
    Effect.flatMap(RunSupervisor, (s) =>
      Effect.map(s.active, (active) =>
        active.some((run) => run.attemptId === attemptId),
      ),
    ),
  );

/* ── bit sees every end_attempt, wherever it came from (bug-forge C3 fix 2, M1) ── */

/** What the worker endpoint's end_attempt does once its end is committed (fix 2, M1). */
export const announceEnd = (
  world: World,
  attemptId: string,
  targetId = TARGET,
) =>
  world.runtime.runPromise(
    Effect.flatMap(AttemptEnds, (ends) =>
      PubSub.publish(ends.published, { targetId, attemptId }),
    ),
  );

export const splitKind = (text: string): string | undefined =>
  /^<bit_message kind="([^"]+)">/u.exec(text)?.[1];

/* ── The operator's message to a running worker (bug-forge C3, A12 W2) ────────── */

export const messageWorker = (
  world: World,
  attemptId: string,
  message: string,
  targetId: string = TARGET,
) =>
  world.run(
    Effect.result(
      Effect.flatMap(RunSupervisor, (s) =>
        s.operatorMessage({ targetId, attemptId, message }),
      ),
    ),
  );

/** Everything the process printed while `body` ran: what a log line would hold. */
export const printedWhile = async (
  body: () => Promise<void>,
): Promise<string> => {
  const printed: string[] = [];
  const keep =
    (original: (...args: unknown[]) => void) =>
    (...args: unknown[]) => {
      printed.push(args.map((arg) => Bun.inspect(arg)).join(" "));
      original(...args);
    };
  const saved = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  console.log = keep(saved.log);
  console.info = keep(saved.info);
  console.warn = keep(saved.warn);
  console.error = keep(saved.error);
  console.debug = keep(saved.debug);
  try {
    await body();
  } finally {
    Object.assign(console, saved);
  }
  return printed.join("\n");
};

/* ── Resume reopens the paused attempt's harness session (bug-forge C4) ──────── */

/** The target's database file, for the few rows a test sets by hand (C4). */
export const huntPath = (world: World) =>
  join(world.base, "fleet", "targets", TARGET, "hunt.sqlite");

/** Starts the intent's first worker, pauses its goal and lets it wind down (Paused). */
export const pausedAttempt = async (world: World, intentId: string) => {
  const started = await world.run(
    Effect.flatMap(RunSupervisor, (s) => s.start(input(world, intentId))),
  );
  await pauseGoal(world);
  await askWindDown(world, started.attemptId);
  await release(world, started.harnessSessionId);
  await until(
    () => intentOf(world, intentId),
    (intent) => intent?.status === "open",
  );
  await pauseGoal(world, false);
  return started;
};

export const resumeAt = (
  world: World,
  intentId: string,
  fromAttemptId: string,
  extra: { readonly workerIndex?: number; readonly definitionId?: string } = {},
) =>
  world.run(
    Effect.flatMap(RunSupervisor, (runs) =>
      Effect.result(
        runs.resume({
          targetId: TARGET,
          intentId,
          fromAttemptId,
          workerIndex: extra.workerIndex ?? 0,
          ...(extra.definitionId === undefined
            ? {}
            : { definitionId: extra.definitionId }),
          workspace: world.workspace,
          title: "bit: shop",
        }),
      ),
    ),
  );

export const resumedOk = async (
  world: World,
  intentId: string,
  fromAttemptId: string,
  extra: { readonly workerIndex?: number; readonly definitionId?: string } = {},
) => {
  const result = await resumeAt(world, intentId, fromAttemptId, extra);
  if (result._tag === "Failure")
    throw new Error(`resume refused: ${result.failure.detail}`);
  return result.success;
};

export const lastPrompt = (world: World, sessionId: string) =>
  world.fake.session(sessionId).prompts.at(-1)?.text ?? "";

export const taskOf = (world: World, attemptId: string) =>
  world.runtime.runPromise(
    Effect.flatMap(SessionTasks, (tasks) =>
      Effect.map(tasks.read(`attempt:${attemptId}`), (read) => {
        const briefing = read.task["briefing"];
        return typeof briefing === "string" ? briefing : "";
      }),
    ),
  );

/** An intent of one kind in the seeded goal, with `extra` workers after the default. */
export const kindIntent = async (
  world: World,
  kind: "fact_check" | "verification" | "finding",
  extra = 0,
) => {
  const lead = await seed(world, 0);
  const intentId = `int-${kind}`;
  await onStore(world, (store) =>
    Effect.gen(function* () {
      yield* store.addIntent(HOST, {
        operationId: `op-${intentId}`,
        goalId: "goal-1",
        intentId,
        question: "Measure it on a read-only route.",
        anchorObservationIds: [],
        addressesDimension: null,
        kind,
        ...(kind === "fact_check"
          ? { statement: "The limit is 30 requests a minute, and enforced." }
          : {}),
      });
      for (let index = 0; index < extra; index += 1)
        yield* store.suggestWorker(HOST, intentId, {
          definitionId: "worker",
          pill: {
            harness: null,
            model: `model-${String(index + 2)}`,
            thinking: null,
          },
          from: "operator",
          stage: null,
        });
    }),
  );
  return { intentId, lead };
};

/** A positive that cites a request, recorded as valid: what a result claim rests on. */
export const citedPositive = async (world: World, attemptId: string) => {
  const caller = await callerOf(world, attemptId);
  return onStore(world, (store) =>
    store.recordObservation(
      caller,
      multiCaseInput({
        operationId: `obs-${attemptId}`,
        outcome: "positive",
        requests: [{ caidoId: "185", kind: "sent", identifies: "fixed" }],
      }),
    ),
  );
};

export const chainKinds = (world: World, intentId: string) =>
  onStore(world, (store) =>
    Effect.map(store.intentEvents(intentId), (events) =>
      events
        .filter(
          (event) =>
            event.kind.startsWith("intent.chain.") ||
            event.kind === "intent.completed",
        )
        .map((event) => event.kind),
    ),
  );

export const afterTriage = (world: World, intentId: string) =>
  world.run(
    Effect.flatMap(RunSupervisor, (s) =>
      s.afterTriage({
        targetId: TARGET,
        intentId,
        workspace: world.workspace,
        title: "bit: shop",
      }),
    ),
  );

/** Saves the goal's default worker's model, as the operator does on its Settings tab. */
export const setDefaultWorker = (
  world: World,
  model: string,
  goalId = "goal-1",
) =>
  onStore(world, (store) =>
    Effect.flatMap(store.goalSettings(goalId), ({ settings, version }) =>
      store.saveGoalSettings(
        goalId,
        {
          ...settings,
          defaultWorker: {
            ...settings.defaultWorker,
            pill: { harness: null, model, thinking: null },
          },
        },
        version,
      ),
    ),
  );

export const viewOf = async (world: World, intentId: string) => {
  const views = await onStore(world, (store) =>
    Effect.flatMap(store.intent(intentId), (intent) =>
      intentViewsOf(store, intent === undefined ? [] : [intent]),
    ),
  );
  const view = views[0];
  if (view === undefined) throw new Error(`no view of ${intentId}`);
  return view;
};

/** The harness says the session was compacted: the one signal, as a driver narrates it. */
export const compacted = (
  world: World,
  sessionId: string,
  id: string,
  more: { readonly idle?: boolean } = {},
) =>
  narrate(world, sessionId, {
    _tag: "marker",
    marker: "compacted",
    text: `The harness's summary after ${id}.`,
    compaction: { id, trigger: "auto", ...more },
  });

export const afterCompactionOf = (world: World, sessionId: string) =>
  world.fake
    .session(sessionId)
    .prompts.filter((prompt) =>
      prompt.text.includes('kind="after-compaction"'),
    );
