/**
 * The planner round's tool surface, over real HTTP against a real SQLite file.
 *
 * Two things are the point, and the first is the one slice 7 exists for.
 *
 * **The toolkit each caller is actually given.** Slice 4 already proved the *store*
 * refuses a caller of the wrong kind, and `store.test.ts` still owns that. What was never
 * true until now is that the tool **list** matches: a round's session could see
 * `record_observation`. So the assertions here are on `tools/list` and on which endpoint
 * answers which bearer, not on a refusal — a store refusal would pass whether or not the
 * tool was advertised, which is exactly how the gap survived slice 5.
 *
 * **The three rules that live inside `create_exploration_intent`.** The budget, the duplicate join and
 * the ended-goal check are enforced at write time inside one transaction (the spec's
 * decision 10), and each refusal has to be instructive rather than bare. They are driven
 * through the real MCP endpoint rather than against the store, because the sentence a
 * planner reads is the tool's and because `failureMode: "return"` — a refusal arriving as
 * a torn-down turn instead of a readable result would be a different failure with the same
 * store behaviour.
 *
 * `ManagedRuntime` owns the layer stack's scope, as in `mcp/server.test.ts`, and the
 * envelope helper is that file's: the 2026-07-28 revision is stateless, so every request
 * carries its own protocol metadata and a test that hand-rolled part of it would be
 * asserting against its own mistake.
 */
import { seedTestAgents, testWorker } from "../agent/testAgents";
import { derivedMessageId } from "../harness/messageId";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Context,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  PubSub,
  Redacted,
  Scope,
} from "effect";
import {
  GOAL_OPENING,
  offeredTools,
  RETIRED_ROLE_TOOLS,
  ROLE_TOOLS,
  answerQuestionMessage,
  builtInBrief,
  goalOpeningMessage,
} from "@bit/prompts";

import { dimensionAddress } from "@bit/contracts";

import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { McpCredentials } from "./credentials";
import { PlannerHarnesses, type PlannerHarnessWire } from "./plannerTools";
import { CONSTRAINT_PROPOSED_GOAL_ENDED_NOTE } from "./constraintTools";
import { STRUCTURE_MAX_LINES } from "../briefing/goalBriefing";
import { NODE_READ_MAX } from "./surfaceReads";
import { McpCallCounter } from "./server";
import { SessionTasks } from "../agent/sessionTasks";
import {
  ConstraintNotices,
  LoopSignals,
  WorkerStopping,
  type AttemptStopInput,
  type LoopSignal,
} from "../run/steering";
import type { ConstraintChange } from "../persistence/constraintStore";
import { ControlPlaneEndpoint } from "../http/controlPlane";
import { AgentHarness } from "../harness/agentHarness";
import { InstanceId } from "../harness/identity";
import { piHarness } from "../harness/piClient";
import { fakeModelsJson, startFakeModel } from "../harness/piFakeModel";
import { HarnessResolver } from "../harness/resolver";
import { goalConversationNarration } from "../plan/goalNarration";

const directory = mkdtempSync(join(tmpdir(), "bit-planner-tools-"));
const databaseFile = join(directory, "hunt.sqlite");

const TARGET = "target-1";
const GOAL = "goal-1";
const ROUND = "rnd-1";
/**
 * A second goal and its round, for `objective_met`.
 *
 * Separate because that disposition **ends** the goal and `openRound` refuses a round under
 * an ended one: declaring the objective met on the goal this suite also plans would make
 * every later test depend on its order.
 */
const GOAL_MET = "goal-met";
const ROUND_MET = "rnd-met";
const BUDGET = 3;
const GOAL_CHAIN = "goal-chain";
const ROUND_CHAIN = "rnd-chain";

const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET } as const;

const ATTEMPT: AttemptCaller = {
  _tag: "attempt",
  callerScope: `${TARGET}/attempt-1`,
  targetId: TARGET,
  intentId: "intent-1",
  attemptId: "attempt-1",
  harnessSessionId: "ses_worker",
  workerId: "worker-1",
  attemptFence: 0,
};

/**
 * The catalogue `list_harnesses` answers from.
 *
 * Two instances, one unready, because the tool's own description promises an unready one
 * is listed with its reason rather than hidden — and because an all-ready list could not
 * show that.
 */
const HARNESS_WIRES: readonly PlannerHarnessWire[] = [
  {
    instance_id: "pi",
    driver: "pi",
    display_name: "Pi",
    ready: true,
    reason: null,
    is_default: true,
    default_model: "gpt-5.6-sol",
    models: ["gpt-5.6-sol", "gpt-6.1-terra"],
  },
  {
    instance_id: "claude-code",
    driver: "claude-code",
    display_name: "Claude Code",
    ready: false,
    reason: "the Claude Agent SDK is not installed on this server",
    is_default: false,
    default_model: "claude-sonnet-5",
    models: ["claude-sonnet-5"],
  },
];

/** Pi's default model takes three thinking levels; nothing else is known (fun fix 1, L5). */
const HARNESSES = Layer.succeed(
  PlannerHarnesses,
  PlannerHarnesses.of({
    listed: Effect.succeed(HARNESS_WIRES),
    optionsOf: (instanceId, model) =>
      (instanceId ?? "pi") === "pi" &&
      (model ?? "gpt-5.6-sol") === "gpt-5.6-sol"
        ? {
            instanceId: "pi",
            model: "gpt-5.6-sol",
            descriptors: [
              {
                id: "thinkingLevel",
                label: "Thinking",
                type: "select",
                options: [
                  { id: "off", label: "Off" },
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                ],
              },
            ],
          }
        : undefined,
  }),
);

/**
 * Everything this suite needs in the target's file, plus both round credentials.
 *
 * **One layer rather than a `beforeAll`, and the ordering is why.** `issue` is an
 * `acquireRelease`, so a credential minted inside a bare effect is revoked the moment that
 * effect ends; it has to be issued into a scope that outlives the tests, and the layer's is
 * the only one there is. And `openRound` refuses a round whose goal does not exist, so the
 * goals, the intent, the attempt and the observation have to be written *before* the
 * credentials are minted — which in a layer is simply the order of the statements.
 *
 * The two rounds are on two goals on purpose: `objective_met` ends a goal, and `openRound`
 * refuses a round under an ended one, so a suite that declared the objective met on the
 * goal it also plans would make every later test depend on its order.
 */
class Seeded extends Context.Service<
  Seeded,
  {
    /** The address of the one untested dimension the seeded observation left. */
    readonly dimension: string;
    /** The observation that raised it, which is also the only thing worth anchoring to. */
    readonly observationId: string;
    readonly roundToken: string;
    readonly butlerToken: string;
    readonly metRoundToken: string;
    readonly workerToken: string;
    readonly challengerToken: string;
    readonly chainRoundToken: string;
  }
>()("test/PlannerSeeded") {
  static readonly layer = Layer.effect(
    Seeded,
    Effect.gen(function* () {
      const store = yield* ObservationStore;
      const credentials = yield* McpCredentials;

      // One goal with one intent, one attempt and one observation under it, so there is
      // real evidence to anchor to and a real dimension to address. `seedAttempt` mints the
      // goal and the intent as well, which is what makes this one statement rather than
      // three.
      yield* store.seedAttempt({
        targetId: TARGET,
        goalId: GOAL,
        goal: "Determine whether authentication rate limits can be bypassed.",
        intentId: ATTEMPT.intentId,
        question: "Probe the per-client limiter.",
        attemptId: ATTEMPT.attemptId,
        workerId: ATTEMPT.workerId,
        harnessInstanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        modelOptions: null,
        harnessSessionId: ATTEMPT.harnessSessionId,
      });
      const recorded = yield* store.recordObservation(
        ATTEMPT,
        multiCaseInput({
          operationId: "op-seed-observation",
          // Linked to the endpoint it tested (goal port G1): read_attempt names it.
          assets: [
            {
              url: "http://127.0.0.1:9/login",
              method: "POST",
              relation: "tested",
            },
          ],
        }),
      );
      // An attempt of another intent of the *same* goal (goal port P5): a worker may not
      // read it, the goal's round may.
      yield* store.seedAttempt({
        targetId: TARGET,
        goalId: GOAL,
        goal: "Determine whether authentication rate limits can be bypassed.",
        intentId: "intent-sibling",
        question: "Probe the per-account limiter.",
        attemptId: "attempt-sibling",
        workerId: "worker-sibling",
        harnessInstanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        modelOptions: null,
        harnessSessionId: "ses_sibling",
      });
      // An attempt of another goal and another intent (goal-loop slice 5a): what a worker
      // and a round may not read, and a round may not steer.
      yield* store.seedAttempt({
        targetId: TARGET,
        goalId: "goal-other",
        goal: "Another goal entirely.",
        intentId: "intent-other",
        question: "Something else.",
        attemptId: "attempt-other",
        workerId: "worker-other",
        harnessInstanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        modelOptions: null,
        harnessSessionId: "ses_other",
      });
      yield* openStartedGoal(store, HOST, {
        operationId: "op-open-goal-met",
        goalId: GOAL_MET,
        title: "A goal a planner will declare met.",
        // A knowledge goal (round goaldef): it can close met with no finding and the reason.
        endsOnFinding: false,
      });

      const planned = yield* store.openRound(HOST, {
        goalId: GOAL,
        roundId: ROUND,
        budget: BUDGET,
        harnessInstanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        harnessSessionId: "ses_planner",
      });
      const met = yield* store.openRound(HOST, {
        goalId: GOAL_MET,
        roundId: ROUND_MET,
        budget: BUDGET,
        harnessInstanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        harnessSessionId: "ses_met",
      });

      const round = yield* credentials.issue({
        _tag: "round",
        targetId: TARGET,
        goalId: GOAL,
        roundId: ROUND,
        roundFence: planned.writeFence,
      });
      const metRound = yield* credentials.issue({
        _tag: "round",
        targetId: TARGET,
        goalId: GOAL_MET,
        roundId: ROUND_MET,
        roundFence: met.writeFence,
      });
      const worker = yield* credentials.issue({
        _tag: "attempt",
        targetId: TARGET,
        intentId: ATTEMPT.intentId,
        attemptId: ATTEMPT.attemptId,
        harnessSessionId: ATTEMPT.harnessSessionId,
        workerId: ATTEMPT.workerId,
        attemptFence: 0,
      });
      // The round's butler (surface tree ST3b-1): the stage that steers and stops.
      const butler = yield* credentials.issue({
        _tag: "butler",
        targetId: TARGET,
        goalId: GOAL,
        roundId: ROUND,
        roundFence: planned.writeFence,
      });
      // A steer this round's butler already delivered (fix 1 nit), for a retry to find by
      // its operation: the tool derives the message id from its scope and operation_id.
      yield* store.recordAttemptSteer({
        messageId: derivedMessageId(
          `${TARGET}/butler/${ROUND}`,
          "steer_attempt:op-steer-retry",
        ),
        attemptId: ATTEMPT.attemptId,
        intentId: ATTEMPT.intentId,
        roundId: ROUND,
        goalId: GOAL,
        targetId: TARGET,
        callerScope: `${TARGET}/butler/${ROUND}`,
        operationId: "op-steer-retry",
        message: "Stay on /api/v2.",
      });

      // An attempt of this goal the round already stopped (slice 6c): a retry of that stop
      // finds it by its operation, a new stop in the same round is refused.
      yield* store.seedAttempt({
        targetId: TARGET,
        goalId: GOAL,
        goal: "Determine whether the login limiter can be bypassed.",
        intentId: "intent-stopped",
        question: "Is the CSV export paginated?",
        attemptId: "attempt-stopped",
        workerId: "worker-stopped",
        harnessInstanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        modelOptions: null,
        harnessSessionId: "ses_stopped",
      });
      yield* store.recordPlannerStop({
        attemptId: "attempt-stopped",
        intentId: "intent-stopped",
        goalId: GOAL,
        targetId: TARGET,
        roundId: ROUND,
        callerScope: `${TARGET}/butler/${ROUND}`,
        operationId: "op-stop-retry",
        messageId: derivedMessageId(
          `${TARGET}/butler/${ROUND}`,
          "stop_attempt:op-stop-retry",
        ),
        reason: "Out of scope",
        message:
          "STOP-SECRET: you are testing the admin API, which is out of scope.",
        // The worker never took the message (goal port W1, B1 review nit): a retry says so.
        messageDelivered: false,
      });

      // A round with a chain (goal-loop slice 4a): one challenger, then the main agent, with
      // two drafts a stage and approval on. Stage 1 is running, with its own credential.
      yield* openStartedGoal(store, HOST, {
        operationId: "op-open-goal-chain",
        goalId: GOAL_CHAIN,
        title: "A goal planned by a chain.",
      });
      const chained = yield* store.openRound(HOST, {
        goalId: GOAL_CHAIN,
        roundId: ROUND_CHAIN,
        budget: 2,
        harnessInstanceId: null,
        providerId: null,
        modelId: null,
        harnessSessionId: null,
        chain: {
          plannerChain: [
            {
              definitionId: "challenger",
              brief: "Narrow it.",
              pill: {
                harness: "pi",
                model: "gpt-6.1-terra",
                thinking: null,
              },
            },
            {
              definitionId: "main-agent",
              brief: "",
              pill: { harness: null, model: null, thinking: null },
            },
          ],
          intentsPerRound: 2,
          requireApproval: false,
          endAsNotMetAfter: 2,
          defaultWorker: {
            definitionId: "worker",
            pill: { harness: "pi", model: "gpt-5.6-sol", thinking: null },
          },
        },
      });
      yield* store.startStage(ROUND_CHAIN, 1, {
        harnessSessionId: "ses_challenger",
        instanceId: "pi",
        providerId: "openai",
        modelId: "gpt-6.1-terra",
        thinking: null,
        message: "the stage's message",
        givenDrafts: 0,
        givenSuggestions: 0,
      });
      const challenger = yield* credentials.issue({
        _tag: "challenger",
        targetId: TARGET,
        goalId: GOAL_CHAIN,
        roundId: ROUND_CHAIN,
        stage: 1,
        roundFence: chained.writeFence,
      });
      const chainRound = yield* credentials.issue({
        _tag: "round",
        targetId: TARGET,
        goalId: GOAL_CHAIN,
        roundId: ROUND_CHAIN,
        roundFence: chained.writeFence,
      });

      return Seeded.of({
        challengerToken: Redacted.value(challenger.token),
        chainRoundToken: Redacted.value(chainRound.token),
        dimension: dimensionAddress(recorded.observationId, 0),
        observationId: recorded.observationId,
        roundToken: Redacted.value(round.token),
        butlerToken: Redacted.value(butler.token),
        metRoundToken: Redacted.value(metRound.token),
        workerToken: Redacted.value(worker.token),
      });
    }),
  );
}

/** Every stop the round's `stop_attempt` handed the supervisor (slice 6c). */
const stopsMade: AttemptStopInput[] = [];

/** Every constraint change `judge_constraint` handed the supervisor (surface tree ST3b-2). */
const constraintsTold: ConstraintChange[] = [];

/** The task registry the endpoint gates through; only the gate's own test registers into it. */
const taskRegistry = ManagedRuntime.make(SessionTasks.layer).runSync(
  Effect.gen(function* () {
    return yield* SessionTasks;
  }),
);

/**
 * One store layer value, so the build memoises one connection (goal port B1): three calls of
 * `ObservationStore.layer` made three connections, and one migrating while the seed's
 * transactions ran met SQLite's write lock.
 */
const storeLayer = ObservationStore.layer(databaseFile);

/** The goal loop's signals the planner's tools announce (slice 6d: Met's wind-down). */
const loopHub = Effect.runSync(PubSub.unbounded<LoopSignal>());
const loopHeard = Effect.runSync(
  PubSub.subscribe(loopHub).pipe(Scope.provide(Effect.runSync(Scope.make()))),
);

const testLayer = Layer.mergeAll(
  ControlPlaneEndpoint.layer({
    harnesses: HARNESSES,
    tasks: Layer.succeed(SessionTasks, taskRegistry),
    // A supervisor that stops whatever it is asked to: what the handler hands it is the test.
    workers: Layer.mergeAll(
      Layer.succeed(LoopSignals, LoopSignals.of({ published: loopHub })),
      Layer.succeed(WorkerStopping, {
        stop: (input) =>
          Effect.sync(() => {
            stopsMade.push(input);
            return {
              attemptId: input.attemptId,
              intentId: "intent-1",
              messageId: input.messageId,
              stoppedAt: 1_000,
              messageDelivered: true,
              status: "interrupted",
            };
          }),
      }),
      // A supervisor that tells every worker a change names: what it is handed is the test.
      Layer.succeed(ConstraintNotices, {
        tell: (_targetId, change) =>
          Effect.sync(() => {
            constraintsTold.push(change);
            return change.notices.length;
          }),
      }),
    ),
  }),
  Seeded.layer,
  McpCredentials.layer,
  McpCallCounter.layer,
  storeLayer,
).pipe(
  Layer.provideMerge(McpCredentials.layer),
  Layer.provideMerge(McpCallCounter.layer),
  Layer.provideMerge(storeLayer),
  Layer.provideMerge(
    TargetStores.ofStore(TARGET).pipe(Layer.provide(storeLayer)),
  ),
);

const runtime = ManagedRuntime.make(testLayer);

let plannerUrl = "";
let butlerUrl = "";
let butlerToken = "";
let challengerUrl = "";
let challengerToken = "";
let chainRoundToken = "";
let workerUrl = "";
let roundToken = "";
let metRoundToken = "";
let workerToken = "";
let dimension = "";
let observationId = "";

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* () {
      const endpoint = yield* ControlPlaneEndpoint;
      const seeded = yield* Seeded;
      plannerUrl = endpoint.plannerMcpUrl;
      butlerUrl = endpoint.butlerMcpUrl;
      butlerToken = seeded.butlerToken;
      challengerUrl = endpoint.challengerMcpUrl;
      challengerToken = seeded.challengerToken;
      chainRoundToken = seeded.chainRoundToken;
      workerUrl = endpoint.mcpUrl;
      roundToken = seeded.roundToken;
      metRoundToken = seeded.metRoundToken;
      workerToken = seeded.workerToken;
      dimension = seeded.dimension;
      observationId = seeded.observationId;
    }),
  );
});

afterAll(async () => {
  await runtime.dispose();
  rmSync(directory, { recursive: true, force: true });
});

let nextId = 1;
const PROTOCOL_VERSION = "2026-07-28";

const ROUTING_KEY: Record<string, "name" | "uri" | undefined> = {
  "tools/call": "name",
  "prompts/get": "name",
  "resources/read": "uri",
};

const envelope = (params: unknown): unknown => {
  const base = (params ?? {}) as Record<string, unknown>;
  return {
    ...base,
    _meta: {
      "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  };
};

const rpc = async (
  url: string,
  method: string,
  params: unknown,
  bearer: string | null,
) => {
  const routingKey = ROUTING_KEY[method];
  const routedName =
    routingKey === undefined
      ? undefined
      : (params as Record<string, unknown> | undefined)?.[routingKey];
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(typeof routedName === "string" ? { "mcp-name": routedName } : {}),
      ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: envelope(params),
    }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body:
      text.length > 0 && text.startsWith("{")
        ? (JSON.parse(text) as Record<string, unknown>)
        : null,
  };
};

interface ToolOutcome {
  readonly isError: boolean;
  readonly data: Record<string, unknown>;
  readonly text: string;
}

/** Reads a tool response without assuming which channel carried a refusal. */
const outcomeOf = (body: Record<string, unknown> | null): ToolOutcome => {
  const result = body?.["result"] as
    | {
        content?: Array<{ text?: string }>;
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
      }
    | undefined;
  const text = result?.content?.[0]?.text ?? "";
  return {
    isError: result?.isError === true,
    data:
      result?.structuredContent ??
      (text.startsWith("{")
        ? (JSON.parse(text) as Record<string, unknown>)
        : {}),
    text,
  };
};

/** The three tools that create an intent, each of which takes `nodes` (surface tree ST2). */
const CREATION_TOOLS = [
  "create_exploration_intent",
  "create_finding_intent",
  "create_fact_check_intent",
];

const callPlannerAsSent = async (
  name: string,
  args: Record<string, unknown>,
  bearer: string,
) =>
  outcomeOf(
    (await rpc(plannerUrl, "tools/call", { name, arguments: args }, bearer))
      .body,
  );

/**
 * Calls a planner tool as the round. An intent names nodes of the surface tree (ST2), and
 * most of this suite is not about that: a creation call that does not say `nodes` is sent
 * the empty list a target with no tree takes, and where the target has a tree its first
 * host, read first as the round must. The host comes from `read_surface` and not from a
 * probing call under the test's operation id: a retry of an operation that made its intent
 * is answered by the store (ST2 review 1, N2), so a probe with other nodes would be a
 * conflict. What `nodes` is held to has its own block at the end.
 */
const callPlanner = async (
  name: string,
  args: Record<string, unknown>,
  bearer: string = roundToken,
) => {
  if (!CREATION_TOOLS.includes(name) || "nodes" in args)
    return callPlannerAsSent(name, args, bearer);
  const tree = await callPlannerAsSent("read_surface", { depth: 0 }, bearer);
  const host = ((tree.data["structure"] as string[] | undefined) ??
    [])[0]?.split(" · ")[0];
  if (host === undefined)
    return callPlannerAsSent(name, { ...args, nodes: [] }, bearer);
  await callPlannerAsSent("read_node_observations", { path: host }, bearer);
  return callPlannerAsSent(name, { ...args, nodes: [host] }, bearer);
};

const toolNames = async (
  url: string,
  bearer: string,
): Promise<readonly string[]> => {
  const response = await rpc(url, "tools/list", {}, bearer);
  expect(response.status).toBe(200);
  const tools = (
    response.body?.["result"] as { tools?: Array<{ name: string }> } | undefined
  )?.tools;
  return (tools ?? []).map((tool) => tool.name).sort();
};

/* ── The toolkit each caller is actually given ───────────────────────────────── */

describe("the tool surface matches the authority", () => {
  test("a planner round is offered the planner tools and not record_observation", async () => {
    const names = await toolNames(plannerUrl, roundToken);
    expect(names).toEqual([
      "ask_operator",
      "close_draft",
      // One creation tool per intent kind (findings loop F5).
      "create_exploration_intent",
      "create_fact_check_intent",
      "create_finding_intent",
      // The target's findings (findings loop F6a); update_finding is the main agent's alone.
      "list_findings",
      "list_harnesses",
      "list_intents",
      "list_observations",
      "list_open_questions",
      // An end of the round that pauses the goal (round savepause1).
      "pause_goal",
      // A side-quest for the operator (findings loop F8b): the main agent's alone.
      "propose_intent",
      // What is recorded on a node of the surface tree, and above it (surface tree ST2).
      "read_ancestor_observations",
      "read_attempt",
      "read_constraints",
      "read_drafts",
      "read_facts",
      "read_finding",
      "read_intent",
      "read_node_observations",
      "read_observation",
      // The tree itself, any part of it (ST2 review 1, L1): the briefing's section is bounded.
      "read_surface",
      "read_task",
      "record_round_disposition",
      "resolve_planner_note",
      // The order its waiting intents start in, and taking one back (round intentorder).
      "set_intent_order",
      "update_finding",
      "withdraw_intent",
    ]);
    // Steering and stopping a worker are the butler's (surface tree ST3b-1).
    expect(names).not.toContain("steer_attempt");
    expect(names).not.toContain("stop_attempt");
    // The goal agent's channel writes are not the main agent's (slice 4b).
    expect(names).not.toContain("send_planner_note");
    expect(names).not.toContain("answer_planner_question");
    // The assertion slice 5 could not make. Not "the store refuses it" — that was always
    // true — but that it is not on the list at all.
    expect(names).not.toContain("record_observation");
    /*
     * The target-scope design's D9, asserted on the tool *list*.
     *
     * `record_asset` is a worker's write because `asset_discoveries.intent_id` and
     * `.attempt_id` are `NOT NULL` with foreign keys, and a round has neither. The store
     * would refuse a round's call anyway — `attemptCallerOrFail` — but a refusal that
     * only happens in the store is a turn the planner spends finding out, and this is the
     * half it can see in its own tool list.
     */
    expect(names).not.toContain("record_asset");
    expect(names).not.toContain("list_assets");
  });

  test("a worker attempt is offered the asset tools and not create_exploration_intent", async () => {
    const names = await toolNames(workerUrl, workerToken);
    expect(names).toEqual([
      // A finding intent's report and its verdict (findings loop F6b-1).
      "await_report_verdict",
      "end_attempt",
      "list_assets",
      "list_attempts",
      // Its own observation to another node of the surface tree (round ptree).
      "move_observation",
      "propose_constraint",
      // What is recorded on a node of the surface tree, above it, and one observation in
      // full (surface tree ST2): a worker told to pull reads them itself.
      "read_ancestor_observations",
      "read_attempt",
      "read_constraints",
      "read_facts",
      // One finding of the target, by id (findings loop F6a).
      "read_finding",
      "read_intent",
      "read_node_observations",
      "read_observation",
      "read_task",
      "record_asset",
      "record_observation",
      "submit_report",
    ]);
    expect(names).not.toContain("create_exploration_intent");
    expect(names).not.toContain("list_findings");
    expect(names).not.toContain("update_finding");
    expect(names).not.toContain("record_round_disposition");
  });

  test("a round calling record_asset on its own endpoint reaches no such tool", async () => {
    /*
     * The strongest form of D9's claim: the *right* credential at the *right* endpoint,
     * naming the worker's write. There is no 401 to hide behind here — the grant is a
     * round's and the planner endpoint serves rounds — so what refuses this is the
     * toolkit, which is the half the model can see.
     *
     * Asserted as "not a success" rather than on an exact message, because an unknown
     * tool name is the MCP runtime's refusal and not ours, and pinning its wording would
     * make this test about `effect/ai`'s phrasing instead of about our tool surface. An
     * unknown name comes back on the JSON-RPC `error` channel rather than as a tool
     * error, which is why both are read here instead of going through `outcomeOf`.
     */
    const called = await rpc(
      plannerUrl,
      "tools/call",
      {
        name: "record_asset",
        arguments: {
          operation_id: "op-planner-asset",
          kind: "host",
          url: "https://app.acme.test/",
          method: null,
          note: "A round has no attempt to record a discovery against.",
        },
      },
      roundToken,
    );
    const rpcError = called.body?.["error"];
    const outcome = outcomeOf(called.body);
    expect(rpcError !== undefined || outcome.isError).toBe(true);
    // Whatever channel carried it, no asset was created for a round.
    expect(outcome.data["asset_id"]).toBeUndefined();
  });

  test("a worker credential at the planner endpoint is refused before any tool list", async () => {
    // The grant half of the boundary. Knowing the planner URL buys nothing: the endpoint
    // serves one role and refuses a resolved grant of any other kind with a 401, before
    // protocol dispatch — so a worker does not even learn the path is there.
    const listed = await rpc(plannerUrl, "tools/list", {}, workerToken);
    expect(listed.status).toBe(401);
    const called = await rpc(
      plannerUrl,
      "tools/call",
      { name: "create_exploration_intent", arguments: {} },
      workerToken,
    );
    expect(called.status).toBe(401);
  });

  test("a round credential at the worker endpoint gets no tool list, not the wrong one", async () => {
    // The precise claim `planSupervisor.ts` makes at the line that registers
    // `urls.plannerMcp`. An earlier version of that comment said a round at the worker URL
    // "would list `record_observation` and be refused `401` for it", which cannot both
    // happen: the role check runs before protocol dispatch, so the round gets **no** tool
    // list at all rather than the wrong one. Asserted on the body as well as the status,
    // because "refused" and "refused without producing a list" are different claims and
    // the comment makes the second.
    const listed = await rpc(workerUrl, "tools/list", {}, roundToken);
    expect(listed.status).toBe(401);
    expect(listed.body?.["result"]).toBeUndefined();
  });

  test("the planner endpoint has no anonymous path either", async () => {
    expect((await rpc(plannerUrl, "tools/list", {}, null)).status).toBe(401);
    expect((await rpc(plannerUrl, "initialize", {}, null)).status).toBe(401);
  });
});

/* ── list_harnesses ──────────────────────────────────────────────────────────── */

describe("list_harnesses", () => {
  test("names instances and models and carries no credential material", async () => {
    const outcome = await callPlanner("list_harnesses", {});
    expect(outcome.isError).toBe(false);
    const harnesses = outcome.data["harnesses"] as
      Array<Record<string, unknown>> | undefined;
    expect(harnesses).toHaveLength(2);
    expect(harnesses?.[0]?.["instance_id"]).toBe("pi");
    expect(harnesses?.[0]?.["models"]).toEqual([
      "gpt-5.6-sol",
      "gpt-6.1-terra",
    ]);
    // Listed, not hidden, with the reason it gave.
    expect(harnesses?.[1]?.["ready"]).toBe(false);
    expect(String(harnesses?.[1]?.["reason"])).toContain("not installed");

    // **The claim this test exists for**, asserted over the whole serialised answer rather
    // than field by field: a field added to the mapping cannot smuggle a secret in without
    // failing here. The round's own bearer is in it too, because that is the one secret
    // this process is holding that a planner could plausibly be handed back.
    const serialised = JSON.stringify(outcome.data);
    for (const forbidden of [
      "authorization",
      "Authorization",
      "bearer",
      "Bearer",
      "token",
      "api_key",
      "apiKey",
      "secret",
      "password",
      "auth",
      roundToken,
      workerToken,
    ]) {
      expect(serialised).not.toContain(forbidden);
    }
  });
});

/* ── The graph reads ─────────────────────────────────────────────────────────── */

describe("the graph reads", () => {
  test("list_observations is a digest carrying the dimension addresses", async () => {
    const outcome = await callPlanner("list_observations", {});
    expect(outcome.isError).toBe(false);
    expect(outcome.data["goal_id"]).toBe(GOAL);
    const observations = outcome.data["observations"] as
      Array<Record<string, unknown>> | undefined;
    expect(observations).toHaveLength(1);
    const first = observations?.[0];
    expect(first?.["intent_id"]).toBe(ATTEMPT.intentId);
    expect(first?.["record_format"]).toBe("caseBased");
    expect(String(first?.["tested_claim"])).toContain("X-Client-Id");
    // The line the briefing prints (thin briefing 1; asserted since fix 1, L2).
    expect(first?.["result_line"]).toBe(multiCaseInput().resultLine);
    // A digest: the cases, actors and per-action counts are the briefing's, not this
    // tool's. What is here is what a planner cannot get from prose — the addresses.
    expect(first?.["cases"]).toBeUndefined();
    const dimensions = first?.["untested_dimensions"] as
      Array<Record<string, unknown>> | undefined;
    expect(dimensions?.[0]?.["address"]).toBe(dimension);
  });

  test("read_observation returns one of the goal's observations in full, as the briefing's Records prints it (goal port G2)", async () => {
    const outcome = await callPlanner("read_observation", {
      observation_id: observationId,
    });
    expect(outcome.isError).toBe(false);
    expect(outcome.data["goal_id"]).toBe(GOAL);
    expect(outcome.data["intent_id"]).toBe(ATTEMPT.intentId);
    // The attempt behind it, for read_attempt's folder (thin briefing 5; fix 1, L2).
    expect(outcome.data["attempt_id"]).toBe(ATTEMPT.attemptId);
    const record = String(outcome.data["record"]);
    expect(record).toContain(`### ${observationId} (sequence`);
    expect(record).toContain("- assets tested: POST http://127.0.0.1:9/login");
    expect(record).toContain("case case-saturate:");
    expect(record).toContain("- worker interpretation (not established fact):");
    // The untested dimensions it raised, with their addresses and state, after the record
    // (G2 fix 2, G2 review 2 L3): the read of a condensed raiser is complete.
    const frontier = await callPlanner("list_open_questions", {});
    const raised = (
      frontier.data["questions"] as Array<Record<string, unknown>>
    ).filter(
      (question) => question["raised_by_observation_id"] === observationId,
    );
    expect(raised.length).toBeGreaterThan(0);
    expect(outcome.data["untested_dimensions"]).toEqual(raised);
    expect(record).toContain(
      `- untested dimensions it raised (${String(raised.length)}), each as it stands now:`,
    );
    for (const question of raised)
      expect(record).toContain(
        `  - [${String(question["address"])}] ${String(question["dimension"])} — `,
      );
    expect(record).not.toContain("untested dimensions it raised: none");
  });

  test("read_observation refuses another goal's observation exactly as it refuses an unknown id, naming nothing of it (goal port G2)", async () => {
    // The met goal's round, and a challenger of a third goal, ask for this goal's one.
    for (const asked of [
      callPlanner(
        "read_observation",
        { observation_id: observationId },
        metRoundToken,
      ),
      callChallenger("read_observation", { observation_id: observationId }),
      callPlanner("read_observation", { observation_id: "obs_000999_nope" }),
    ]) {
      const outcome = await asked;
      expect(outcome.isError).toBe(true);
      expect(outcome.data["reason"]).toBe("invalid");
      expect(String(outcome.data["detail"])).toContain(
        "is not an observation of goal",
      );
      expect(JSON.stringify(outcome.data)).not.toContain("X-Client-Id");
    }
  });

  test("list_open_questions is the frontier with its state", async () => {
    const outcome = await callPlanner("list_open_questions", {});
    expect(outcome.isError).toBe(false);
    const questions = outcome.data["questions"] as
      Array<Record<string, unknown>> | undefined;
    expect((questions ?? []).length).toBeGreaterThan(0);
    const found = (questions ?? []).find(
      (question) => question["address"] === dimension,
    );
    expect(found).toBeDefined();
    expect(found?.["status"]).toBe("uninvestigated");
    expect(found?.["raised_by_observation_id"]).toBe(observationId);
  });

  test("list_intents shows live intents and says how many finished ones it hid", async () => {
    const outcome = await callPlanner("list_intents", {});
    expect(outcome.isError).toBe(false);
    const intents = outcome.data["intents"] as
      Array<Record<string, unknown>> | undefined;
    expect(
      intents?.some((intent) => intent["intent_id"] === ATTEMPT.intentId),
    ).toBe(true);
    expect(typeof outcome.data["finished_omitted"]).toBe("number");
  });

  test("the list reads page through the MCP route, and refuse a limit or cursor that is none (ST4b, item 1)", async () => {
    for (const [tool, args] of [
      ["list_observations", { limit: 1 }],
      ["list_intents", { include_finished: true, limit: 1 }],
      ["list_open_questions", { limit: 1 }],
    ] as const) {
      const page = await callPlanner(tool, args);
      expect({ tool, isError: page.isError }).toEqual({ tool, isError: false });
      expect(page.data["returned"]).toBe(1);
      expect(page.data["total"]).toBe(
        Number(page.data["returned"]) + Number(page.data["remaining"]),
      );
      // One cursor name across the three (ST4b review 2), and no other.
      expect(typeof page.data["cursor"]).toBe("string");
      expect(Object.keys(page.data)).not.toContain("next_after");
      if (Number(page.data["remaining"]) > 0)
        expect(String(page.data["next"])).toContain(
          `newer than the ones here (this read lists the oldest first): call ${tool}(`,
        );
      // A planner's intents carry no created_at: the goal agent's builder is the same one.
      if (tool === "list_intents")
        expect(
          Object.keys(
            (page.data["intents"] as Array<Record<string, unknown>>)[0] ?? {},
          ),
        ).not.toContain("created_at");
      // 100 is the most a page takes; 101 is refused (ST4b review 2, R5).
      const most = await callPlanner(tool, { ...args, limit: 100 });
      expect({ tool, isError: most.isError }).toEqual({ tool, isError: false });
      // Sent as text, as some models do, and as the word null: the same page.
      const asText = await callPlanner(tool, { ...args, limit: "1" });
      expect(asText.data["returned"]).toBe(1);
      const nullWord = await callPlanner(tool, { ...args, limit: "null" });
      expect(nullWord.isError).toBe(false);
      for (const bad of [0, "two", -3, 101]) {
        const refused = await callPlanner(tool, { ...args, limit: bad });
        expect({ tool, bad, isError: refused.isError }).toEqual({
          tool,
          bad,
          isError: true,
        });
        expect(refused.data["reason"]).toBe("invalid");
        expect(String(refused.data["detail"])).toContain(
          "limit is a whole number from 1",
        );
      }
    }
    const intent = await callPlanner("list_intents", {
      include_finished: true,
      after: "no-such-intent",
    });
    expect(intent.isError).toBe(true);
    expect(String(intent.data["detail"])).toContain("'no-such-intent'");
    const question = await callPlanner("list_open_questions", {
      after: "no-such-address",
    });
    expect(question.isError).toBe(true);
    expect(String(question.data["detail"])).toBe(
      "'no-such-address' is not a question of goal goal-1: after takes the cursor a page answered, and a cursor cannot be guessed. If a page answered it, what it named has been dismissed since. Leave it out for the first page. Nothing was read.",
    );
    // An observation id, not a number a model can make up (ST4b fix 1, RV-L2).
    const cursor = await callPlanner("list_observations", { after: "211" });
    expect(cursor.isError).toBe(true);
    expect(String(cursor.data["detail"])).toBe(
      "'211' is not an observation of goal goal-1 or of a goal it reads: after takes the cursor a page answered, and a cursor cannot be guessed. If a page answered it, what it named has been dismissed since. Leave it out for the first page. Nothing was read.",
    );
    // Over 100 is refused, not clamped without a word (RV-N4).
    const over = await callPlanner("list_observations", { limit: 150 });
    expect(over.isError).toBe(true);
    expect(String(over.data["detail"])).toContain(
      "limit is a whole number from 1 to 100",
    );
  });
});

/* ── Constraints (surface tree ST3b-2) ──────────────────────────────────────── */

describe("constraints: a worker proposes, the butler judges, every role reads the approved ones (surface tree ST3b-2)", () => {
  const RULE = "More than 5 logins a minute lock the account for an hour.";
  let behavioural = "";
  let policy = "";

  test("a behavioural proposal with no evidence is refused, and one naming a node that does not exist is refused with the nearest paths", async () => {
    const bare = await callWorker("propose_constraint", {
      operation_id: "con-bare",
      kind: "behavioural",
      rule: RULE,
      why: "Seen twice.",
    });
    expect(bare.isError).toBe(true);
    expect(bare.data).toMatchObject({ reason: "evidence" });
    const nowhere = await callWorker("propose_constraint", {
      operation_id: "con-nowhere",
      kind: "policy",
      node: "no-such-host.test/admin",
      rule: "Do not touch it.",
      why: "The operator said so.",
    });
    expect(nowhere.isError).toBe(true);
    expect(nowhere.data).toMatchObject({ reason: "unknown_path" });
    const both = await callWorker("propose_constraint", {
      operation_id: "con-both",
      kind: "behavioural",
      rule: RULE,
      why: "Seen twice.",
      evidence: [{ observation_id: observationId, caido_id: "1188" }],
    });
    expect(both.data).toMatchObject({ reason: "invalid" });
    // A request no observation of this target stored is named (ST3c, L2).
    const unstored = await callWorker("propose_constraint", {
      operation_id: "con-unstored",
      kind: "behavioural",
      rule: RULE,
      why: "Seen twice.",
      evidence: [{ caido_id: "1188" }],
    });
    expect(unstored.data).toMatchObject({ reason: "evidence" });
    expect(String(unstored.data["detail"])).toContain("'1188'");
  });

  test("a proposal is saved pending and replays under its operation id; the same id with other words is a conflict", async () => {
    const args = {
      operation_id: "con-1",
      kind: "behavioural",
      node: null,
      rule: `  ${RULE}  `,
      why: "The sixth login answered 429 and the account stayed locked.",
      evidence: [{ observation_id: observationId }],
    };
    const proposed = await callWorker("propose_constraint", args);
    expect(proposed.isError).toBe(false);
    expect(proposed.data).toMatchObject({ status: "pending", replayed: false });
    expect(String(proposed.data["note"])).toContain("binds nobody yet");
    behavioural = String(proposed.data["constraint_id"]);
    const again = await callWorker("propose_constraint", args);
    expect(again.data).toMatchObject({
      constraint_id: behavioural,
      status: "pending",
      replayed: true,
    });
    const other = await callWorker("propose_constraint", {
      ...args,
      rule: "Something else.",
    });
    expect(other.data).toMatchObject({ reason: "conflict" });
    const asPolicy = await callWorker("propose_constraint", {
      operation_id: "con-2",
      kind: "policy",
      rule: "Never change another user's password.",
      why: "It locks real users out.",
    });
    expect(asPolicy.data).toMatchObject({ status: "pending" });
    policy = String(asPolicy.data["constraint_id"]);
  });

  test("a worker whose goal has ended is told its proposal went to the operator (ST4b, ST3c review 2 O3)", async () => {
    // A second connection on the test's file: the store's client is not in this layer.
    const db = new Database(databaseFile);
    const statusOf = () =>
      db
        .query<{ status: string }, [string]>(
          "SELECT status FROM goals WHERE id = ?",
        )
        .get(GOAL)?.status;
    const before = statusOf() ?? "";
    expect(before).toBe("running");
    db.query("UPDATE goals SET status = 'completed_met' WHERE id = ?").run(
      GOAL,
    );
    try {
      const proposed = await callWorker("propose_constraint", {
        operation_id: "con-ended",
        kind: "behavioural",
        rule: "The session cookie outlives a logout by 5 minutes.",
        why: "Seen once, after a logout.",
        evidence: [{ observation_id: observationId }],
      });
      expect(proposed.isError).toBe(false);
      expect(proposed.data).toMatchObject({
        status: "operator_review",
        replayed: false,
      });
      expect(proposed.data["note"]).toBe(CONSTRAINT_PROPOSED_GOAL_ENDED_NOTE);
    } finally {
      db.query("UPDATE goals SET status = ? WHERE id = ?").run(before, GOAL);
    }
    expect(statusOf()).toBe("running");
    db.close();
  });

  test("a pending proposal is in nobody's read_constraints, the worker that proposed it included", async () => {
    for (const read of [
      await callWorker("read_constraints", {}),
      await callButler("read_constraints", { path: null }),
      await callPlanner("read_constraints", {}),
      await callChallenger("read_constraints", {}),
    ]) {
      expect(read.isError).toBe(false);
      expect(JSON.stringify(read.data)).not.toContain(behavioural);
      expect(JSON.stringify(read.data)).not.toContain(policy);
    }
  });

  test("only the butler judges: no other role's endpoint has the tool", async () => {
    for (const [url, token] of [
      [workerUrl, workerToken],
      [plannerUrl, roundToken],
      [challengerUrl, challengerToken],
    ] as const) {
      const response = await rpc(
        url,
        "tools/call",
        {
          name: "judge_constraint",
          arguments: {
            operation_id: "judge-elsewhere",
            constraint_id: behavioural,
            decision: "approve",
          },
        },
        token,
      );
      expect(JSON.stringify(response.body)).not.toContain('"approved"');
    }
    const still = await callWorker("read_constraints", {});
    expect(still.data).toMatchObject({ applying_count: 0 });
  });

  test("the butler's approval of a policy is refused; sent to the operator it binds nobody", async () => {
    const refused = await callButler("judge_constraint", {
      operation_id: "judge-policy",
      constraint_id: policy,
      decision: "approve",
    });
    expect(refused.isError).toBe(true);
    expect(refused.data).toMatchObject({ reason: "policy" });
    const sent = await callButler("judge_constraint", {
      operation_id: "judge-policy-2",
      constraint_id: policy,
      decision: "to_operator",
      remark: "It is a policy rule.",
    });
    expect(sent.data).toMatchObject({
      status: "operator_review",
      workers_told: 0,
      replayed: false,
    });
    expect(constraintsTold).toHaveLength(0);
    const read = await callWorker("read_constraints", {});
    expect(read.data).toMatchObject({ applying_count: 0 });
  });

  test("judge_constraint waits for the butler to read its task", async () => {
    const registration = await Effect.runPromise(
      taskRegistry.register({
        key: `butler:${ROUND}`,
        role: "butler",
        read: Effect.succeed({ task: { round: ROUND }, fingerprint: "b-con" }),
      }),
    );
    try {
      const unread = await callButler("judge_constraint", {
        operation_id: "judge-gated",
        constraint_id: behavioural,
        decision: "approve",
      });
      expect(unread.isError).toBe(true);
      expect(unread.data).toMatchObject({ reason: "task_unread" });
    } finally {
      await Effect.runPromise(registration.release);
    }
  });

  test("the butler merges path segments through its own tool: refused by name for a path that is none, unread task included, and the old path is read afterwards (round graphids)", async () => {
    for (const id of ["ex_1", "ex_2"])
      await callWorker("record_asset", {
        operation_id: `ids-${id}`,
        kind: "endpoint",
        url: `https://ids.test/exchanges/${id}`,
        method: "GET",
        note: "seen",
      });
    const paths = ["ex_1", "ex_2"].map((id) => `ids.test:443/exchanges/${id}`);
    const registration = await Effect.runPromise(
      taskRegistry.register({
        key: `butler:${ROUND}`,
        role: "butler",
        read: Effect.succeed({ task: { round: ROUND }, fingerprint: "b-ids" }),
      }),
    );
    try {
      const unread = await callButler("merge_path_segments", { paths });
      expect(unread.data).toMatchObject({ reason: "task_unread" });
    } finally {
      await Effect.runPromise(registration.release);
    }
    const unknown = await callButler("merge_path_segments", {
      paths: [paths[0], "ids.test:443/exchanges/ex_9"],
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.data).toMatchObject({ reason: "unknown_path" });
    const merged = await callButler("merge_path_segments", { paths });
    expect(merged.isError).toBe(false);
    expect(merged.data).toMatchObject({
      template: "ids.test:443/exchanges/{id}",
    });
    const read = await callButler("read_surface", { path: paths[0], depth: 0 });
    expect(read.data).toMatchObject({ path: "ids.test:443/exchanges/{id}" });
  });

  test("every write of the butler waits for it to read its task: resolve_planner_note, steer_attempt and stop_attempt too (ST3b-1 review 2, L1)", async () => {
    const registration = await Effect.runPromise(
      taskRegistry.register({
        key: `butler:${ROUND}`,
        role: "butler",
        read: Effect.succeed({ task: { round: ROUND }, fingerprint: "b-l1" }),
      }),
    );
    try {
      const refusals = [
        await callButler("resolve_planner_note", {
          operation_id: "l1-resolve",
          note_id: "pn_any",
          outcome: "declined",
          reason: "Not read yet.",
          intent_ids: [],
        }),
        await callButler("steer_attempt", {
          operation_id: "l1-steer",
          attempt_id: ATTEMPT.attemptId,
          message: "Stay on the route you were given.",
        }),
        await callButler("stop_attempt", {
          operation_id: "l1-stop",
          attempt_id: ATTEMPT.attemptId,
          reason: "Stray.",
          message: "Stop here.",
        }),
      ];
      for (const refusal of refusals) {
        expect(refusal.isError).toBe(true);
        expect(refusal.data).toMatchObject({ reason: "task_unread" });
      }
      // Its reads are not held: the task itself, and what it reads to decide.
      const task = await callButler("read_task", {});
      expect(task.isError).toBe(false);
      // Read, the same resolve is past the gate: refused for the note it names, not
      // for the task.
      const read = await callButler("resolve_planner_note", {
        operation_id: "l1-resolve-2",
        note_id: "pn_any",
        outcome: "declined",
        reason: "Read now.",
        intent_ids: [],
      });
      expect(read.data).not.toMatchObject({ reason: "task_unread" });
    } finally {
      await Effect.runPromise(registration.release);
    }
  });

  test("an approved behavioural constraint is in force: the running worker it reaches is told once, and every role reads it", async () => {
    const args = {
      operation_id: "judge-1",
      constraint_id: behavioural,
      decision: "approve",
      duplicate_of: "null",
      remark: null,
    };
    const judged = await callButler("judge_constraint", args);
    expect(judged.isError).toBe(false);
    expect(judged.data).toMatchObject({
      constraint_id: behavioural,
      status: "approved",
      replayed: false,
    });
    // The whole target reaches every running attempt: the seeded worker is one.
    expect(constraintsTold).toHaveLength(1);
    expect(constraintsTold[0]?.constraint).toMatchObject({
      id: behavioural,
      kind: "behavioural",
      rule: RULE,
      nodePath: null,
    });
    expect(
      constraintsTold[0]?.notices.map((notice) => [
        notice.attemptId,
        notice.what,
      ]),
    ).toContainEqual([ATTEMPT.attemptId, "applies"]);
    expect(judged.data["workers_told"]).toBe(
      constraintsTold[0]?.notices.length,
    );
    // A retry writes nothing and tells nobody again.
    const again = await callButler("judge_constraint", args);
    expect(again.data).toMatchObject({ status: "approved", replayed: true });
    expect(constraintsTold).toHaveLength(1);
    for (const read of [
      await callWorker("read_constraints", {}),
      await callButler("read_constraints", {}),
      await callPlanner("read_constraints", {}),
      await callChallenger("read_constraints", {}),
    ]) {
      expect(read.data).toMatchObject({
        path: null,
        applying_count: 1,
        applying: [
          "On the whole target:",
          `- [${behavioural} · behavioural] ${RULE}`,
        ],
        below_count: 0,
      });
    }
    // Judged once: a second judgement under a new operation id is refused.
    const twice = await callButler("judge_constraint", {
      ...args,
      operation_id: "judge-1b",
      decision: "to_operator",
    });
    expect(twice.data).toMatchObject({ reason: "unknown" });
  });

  test("read_constraints(path) splits what applies on the node from what sits below it, and counts both", async () => {
    // The approved behavioural rule of the test above is on the whole target; this one
    // sits on the seeded login's node, below its host.
    const HOST_NODE = "127.0.0.1:9";
    const ENDPOINT_NODE = "127.0.0.1:9/login";
    const below = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        return yield* store.writeConstraint(TARGET, {
          nodePath: ENDPOINT_NODE,
          kind: "policy",
          rule: "Never send this request twice in a second.",
          why: null,
        });
      }),
    );
    const host = await callWorker("read_constraints", { path: HOST_NODE });
    expect(host.isError).toBe(false);
    expect(host.data).toMatchObject({
      path: HOST_NODE,
      applying_count: 1,
      below_count: 1,
    });
    expect(host.data["below"]).toEqual([
      `On ${ENDPOINT_NODE} and everything under it:`,
      `- [${below.id} · policy] Never send this request twice in a second.`,
    ]);
    // On the node itself both apply and nothing is below.
    const node = await callWorker("read_constraints", { path: ENDPOINT_NODE });
    expect(node.data).toMatchObject({ applying_count: 2, below_count: 0 });
  });

  test("read_constraints refuses a path that names no node", async () => {
    const nowhere = await callWorker("read_constraints", {
      path: "no-such-host.test",
    });
    expect(nowhere.isError).toBe(true);
    expect(nowhere.data).toMatchObject({ reason: "unknown_path" });
  });
});

/* ── create_exploration_intent ──────────────────────────────────────────────────────────────── */

describe("create_exploration_intent", () => {
  test("a round commits an anchored intent that appears under the goal", async () => {
    const anchor = observationId;
    // Read first: an anchor this round has not read is refused (thin briefing fix 1, M2).
    expect(
      (await callPlanner("read_observation", { observation_id: anchor }))
        .isError,
    ).toBe(false);
    const outcome = await callPlanner("create_exploration_intent", {
      operation_id: "op-anchored",
      question:
        "Does the limiter reset on a new window for a rotated client id?",
      anchor_observation_ids: [anchor],
      addresses_dimension: dimension,
      suggested_instance_id: "pi",
      suggested_model: "gpt-5.6-sol",
    });
    expect(outcome.isError).toBe(false);
    expect(outcome.data["goal_id"]).toBe(GOAL);
    expect(outcome.data["anchored_to"]).toEqual([anchor]);
    expect(outcome.data["top_level"]).toBe(false);
    expect(outcome.data["addresses_dimension_id"]).not.toBeNull();
    // The budget is reported rather than only enforced, so a planner knows where it
    // stands before it is refused.
    expect(outcome.data["budget"]).toBe(BUDGET);
    expect(outcome.data["intents_added"]).toBe(1);
    expect(outcome.data["intents_remaining"]).toBe(BUDGET - 1);

    // Under the goal, in the store, with the suggestion stored as a suggestion.
    const stored = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        store.intent(String(outcome.data["intent_id"])),
      ),
    );
    expect(stored?.goalId).toBe(GOAL);
    expect(stored?.status).toBe("open");
    expect(stored?.anchoredTo).toEqual([anchor]);
    expect(stored?.suggestion.instanceId).toBe("pi");
  });

  test("a suggested thinking level the model does not offer is refused, naming the ones it does (fun fix 1, L5)", async () => {
    const outcome = await callPlanner("create_exploration_intent", {
      operation_id: "op-unoffered-level",
      question: "Does the limiter count requests per user or per token?",
      anchor_observation_ids: [],
      suggested_instance_id: "pi",
      suggested_model: "gpt-5.6-sol",
      suggested_model_options: [{ id: "thinkingLevel", value: "xhigh" }],
    });
    expect(outcome.isError).toBe(true);
    expect(outcome.data["reason"]).toBe("invalid");
    expect(String(outcome.data["detail"])).toBe(
      'suggested_model_options sets thinkingLevel to "xhigh", which gpt-5.6-sol on pi does not offer; it offers off, low, high. Nothing was created.',
    );
    // An option the model does not take at all is refused the same way.
    const unknown = await callPlanner("create_exploration_intent", {
      operation_id: "op-unoffered-option",
      question: "Does the limiter count requests per user or per token?",
      anchor_observation_ids: [],
      suggested_model_options: [{ id: "effort", value: "high" }],
    });
    expect(String(unknown.data["detail"])).toBe(
      "suggested_model_options sets effort, which gpt-5.6-sol on pi does not take; it takes thinkingLevel. Nothing was created.",
    );
  });

  test("the same operation_id replays and does not spend the budget twice", async () => {
    // The whole reason the intent id is **derived** from the caller scope and the
    // operation id rather than minted: a fresh id would hash differently, and the receipt
    // would refuse the retry as a conflict — turning the one mechanism that makes a lost
    // response safe into a refusal.
    const anchor = observationId;
    const again = await callPlanner("create_exploration_intent", {
      operation_id: "op-anchored",
      question:
        "Does the limiter reset on a new window for a rotated client id?",
      anchor_observation_ids: [anchor],
      addresses_dimension: dimension,
      suggested_instance_id: "pi",
      suggested_model: "gpt-5.6-sol",
    });
    expect(again.isError).toBe(false);
    expect(again.data["replayed"]).toBe(true);
    expect(again.data["intents_added"]).toBe(1);
  });

  test("a duplicate is refused naming what it duplicates", async () => {
    const outcome = await callPlanner("create_exploration_intent", {
      operation_id: "op-duplicate",
      question:
        "A differently worded question about the same untested dimension.",
      anchor_observation_ids: [],
      addresses_dimension: dimension,
    });
    expect(outcome.isError).toBe(true);
    expect(outcome.data["reason"]).toBe("duplicate");
    // Named structurally *and* quoted in the sentence, so the planner can choose
    // differently without having to guess what it collided with.
    expect(String(outcome.data["duplicate_of"])).toMatch(/^int_/);
    expect(String(outcome.data["detail"])).toContain("rotated client id");
    expect(String(outcome.data["detail"])).toContain("NOT created");
  });

  test("an anchor that is not recorded evidence is refused with the store's instruction", async () => {
    const outcome = await callPlanner("create_exploration_intent", {
      operation_id: "op-bad-anchor",
      question: "Anchored to an intent, which is not evidence.",
      anchor_observation_ids: [ATTEMPT.intentId],
      addresses_dimension: null,
    });
    expect(outcome.isError).toBe(true);
    expect(outcome.data["reason"]).toBe("anchoring");
    expect(String(outcome.data["detail"])).toContain("is an intent");
    expect(String(outcome.data["detail"])).toContain(
      "Leave anchorObservationIds empty",
    );
  });

  test("the budget is spent at N, and the (N+1)th is refused instructively", async () => {
    // One intent is already committed. Two more fill the budget of three.
    for (const index of [2, 3]) {
      const filled = await callPlanner("create_exploration_intent", {
        operation_id: `op-fill-${String(index)}`,
        question: `A top-level direction, number ${String(index)}.`,
        anchor_observation_ids: [],
        addresses_dimension: null,
      });
      expect(filled.isError).toBe(false);
      expect(filled.data["intents_added"]).toBe(index);
    }

    const refused = await callPlanner("create_exploration_intent", {
      operation_id: "op-over-budget",
      question: "One more than this round may add.",
      anchor_observation_ids: [],
      addresses_dimension: null,
    });
    expect(refused.isError).toBe(true);
    expect(refused.data["reason"]).toBe("budget_spent");
    const detail = String(refused.data["detail"]);
    // Instructive, not bare: it says the budget is spent, what to do instead, and that a
    // new operation id will not help.
    expect(detail).toContain("budget of 3");
    expect(detail).toContain("record this round's disposition");
    expect(detail).toContain("new operation id will not raise it");
    expect(detail).toContain("NOT created");

    // And nothing was written for it.
    const intents = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) => store.intentsForGoal(GOAL)),
    );
    // The three seeded intents (the third, slice 6c's stopped attempt's) plus the three the
    // round added.
    expect(intents).toHaveLength(6);
  });
});

/* ── A close states its basis (round goaldef) ────────────────────────────────── */

/*
 * Before the suite's own `record_round_disposition` tests on purpose: a refused close
 * records nothing, so this round is still free to conclude below — which is itself the
 * thing a refusal promises.
 */
describe("a refused close leaves the round free to answer again (round goaldef)", () => {
  test("a met close on a goal that ends on a finding is refused with no accepted finding, and nothing is recorded (round goaldef)", async () => {
    const outcome = await callPlanner("record_round_disposition", {
      disposition: "objective_met",
      rationale: "The positive observation establishes the objective.",
      finding_ids: [],
      observation_ids: [observationId],
      no_finding_reason: null,
    });
    expect(outcome.isError).toBe(true);
    expect(outcome.data["reason"]).toBe("no_accepted_finding");
    const detail = String(outcome.data["detail"]);
    expect(detail).toContain("NOT recorded");
    expect(detail).toContain("create_finding_intent");
    const read = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        Effect.all({
          goal: store.loadGoal(GOAL),
          round: store.loadRound(ROUND),
        }),
      ),
    );
    expect(read.goal?.status).toBe("running");
    expect(read.round?.disposition).toBeNull();
  });

  test("a ruled-out close is refused with no negative observation cited, and with a positive cited (round goaldef)", async () => {
    const bare = await callPlanner("record_round_disposition", {
      disposition: "ruled_out",
      rationale: "Every path refused the second use.",
    });
    expect(bare.isError).toBe(true);
    expect(bare.data["reason"]).toBe("close_basis");
    const positive = await callPlanner("record_round_disposition", {
      disposition: "ruled_out",
      rationale: "Every path refused the second use.",
      observation_ids: [observationId],
    });
    expect(positive.isError).toBe(true);
    expect(positive.data["reason"]).toBe("close_basis");
    expect(String(positive.data["detail"])).toContain("is positive");
    const goal = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) => store.loadGoal(GOAL)),
    );
    expect(goal?.status).toBe("running");
  });
});

/* ── record_round_disposition ────────────────────────────────────────────────── */

describe("record_round_disposition", () => {
  test("a disposition can still be recorded after the budget is spent", async () => {
    // The requirement the budget refusal's own sentence promises. It holds because the
    // budget lives on the `create_exploration_intent` path alone and this write consults it nowhere —
    // asserted rather than assumed, because a requirement satisfied by an absence is one a
    // later change can break silently.
    const outcome = await callPlanner("record_round_disposition", {
      disposition: "actionable",
      rationale:
        "Three directions were worth running and the budget stopped me adding more.",
    });
    expect(outcome.isError).toBe(false);
    expect(outcome.data["round_id"]).toBe(ROUND);
    expect(outcome.data["disposition"]).toBe("actionable");
    expect(outcome.data["intents_added"]).toBe(BUDGET);
    // `actionable` is not `objective_met`, so the goal is untouched.
    expect(outcome.data["goal_ended"]).toBe(false);

    const goal = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) => store.loadGoal(GOAL)),
    );
    expect(goal?.status).toBe("running");
  });

  test("a round concludes once; a second call is a conflict naming what was recorded", async () => {
    const outcome = await callPlanner("record_round_disposition", {
      disposition: "waiting",
      rationale: "A change of mind.",
    });
    expect(outcome.isError).toBe(true);
    expect(outcome.data["reason"]).toBe("conflict");
    expect(String(outcome.data["detail"])).toContain(
      "already recorded the disposition 'actionable'",
    );
  });

  test("the rationale is stored on the row beside the disposition", async () => {
    const round = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) => store.loadRound(ROUND)),
    );
    expect(round?.disposition).toBe("actionable");
    expect(round?.dispositionRationale).toContain("Three directions");
  });
});

/* ── The ended-goal gap, and objective_met ───────────────────────────────────── */

describe("objective_met ends the goal, and an ended goal takes no more intents", () => {
  test("a met close on a knowledge goal states its basis: refused bare, taken with no_finding_reason (round goaldef)", async () => {
    const bare = await callPlanner(
      "record_round_disposition",
      {
        disposition: "objective_met",
        rationale: "The recorded observations establish the objective.",
      },
      metRoundToken,
    );
    expect(bare.isError).toBe(true);
    expect(bare.data["reason"]).toBe("close_basis");
    expect(String(bare.data["detail"])).toContain("no_finding_reason");
  });

  test("objective_met ends the goal with endedBy 'planner' and the rationale as its reason", async () => {
    const outcome = outcomeOf(
      (
        await rpc(
          plannerUrl,
          "tools/call",
          {
            name: "record_round_disposition",
            arguments: {
              disposition: "objective_met",
              rationale:
                "The recorded observations establish the objective; nothing further is needed.",
              no_finding_reason:
                "The question is answered by what was read; there is no vulnerability to report.",
            },
          },
          metRoundToken,
        )
      ).body,
    );
    expect(outcome.isError).toBe(false);
    expect(outcome.data["goal_ended"]).toBe(true);
    // Met ended it: the goal's wind-down is told (slice 6d), so its other agents wrap up.
    expect(
      [...Effect.runSync(PubSub.takeAll(loopHeard))].filter(
        (signal) => signal._tag === "goalChanged" && signal.goalId === GOAL_MET,
      ),
    ).toHaveLength(1);

    const goal = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) => store.loadGoal(GOAL_MET)),
    );
    expect(goal?.status).toBe("completed_met");
    // The one disposition with a consequence beyond the round, and the record says who.
    expect(goal?.endedBy).toBe("planner");
    expect(goal?.endReason).toContain("establish the objective");
    // What the close rested on is kept with the goal (round goaldef).
    expect(goal?.endBasis).toEqual({
      kind: "no_finding",
      findingIds: [],
      observationIds: [],
      noFindingReason:
        "The question is answered by what was read; there is no vulnerability to report.",
    });
  });

  test("create_exploration_intent under the ended goal is refused, naming the status", async () => {
    // Ruling 2: ending a goal interrupts nothing, so this round's credential still works —
    // `checkRoundAuthority` has four checks and no goal-status check, deliberately. What
    // ending a goal stops is dispatch, and `create_exploration_intent` is the last dispatch-shaped gap.
    const outcome = await callPlanner(
      "create_exploration_intent",
      {
        operation_id: "op-after-met",
        question: "Work under a goal that is over.",
        anchor_observation_ids: [],
        addresses_dimension: null,
      },
      metRoundToken,
    );
    expect(outcome.isError).toBe(true);
    expect(outcome.data["reason"]).toBe("goal_ended");
    const detail = String(outcome.data["detail"]);
    expect(detail).toContain("is completed_met");
    expect(detail).toContain("NOT created");
    // Instructive: it says what the round may still do.
    expect(detail).toContain("record this round's disposition");

    const intents = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        store.intentsForGoal(GOAL_MET),
      ),
    );
    expect(intents).toEqual([]);
  });
});

/* ── Writes stay goal-scoped ─────────────────────────────────────────────────── */

describe("a round's reads may be broad and its writes are not", () => {
  test("every read answers for the credential's goal and takes no goal argument", async () => {
    // There is no `goal_id` parameter on any tool in this file, so this is an assertion
    // about the advertised schema rather than about a refusal: a planner has no way to
    // *ask* about another goal.
    const response = await rpc(plannerUrl, "tools/list", {}, roundToken);
    const tools = response.body?.["result"] as
      | Array<never>
      | { tools?: Array<{ name: string; inputSchema: unknown }> }
      | undefined as
      { tools?: Array<{ name: string; inputSchema: unknown }> } | undefined;
    for (const tool of tools?.tools ?? []) {
      expect(JSON.stringify(tool.inputSchema)).not.toContain("goal_id");
    }
  });

  test("the per-scope call tally counts this round's authenticated requests", async () => {
    // The other half of tolerating a first-turn tool absence (DECISIONS.md §24.2 caveat
    // 1): a round that settles with no disposition and **zero** requests under its scope
    // never had its tools, where one with requests had them and chose to say nothing.
    // Without this the two are the same empty round.
    const counted = await runtime.runPromise(
      Effect.flatMap(McpCallCounter, (counter) =>
        Effect.all({
          round: counter.countFor(`${TARGET}/round/${ROUND}`),
          phantom: counter.countFor(`${TARGET}/round/rnd-never-called`),
        }),
      ),
    );
    expect(counted.round).toBeGreaterThan(0);
    expect(counted.phantom).toBe(0);
  });
});

/* ── The challenger endpoint (goal-loop slice 4a) ────────────────────────────── */

const callChallenger = async (
  name: string,
  args: Record<string, unknown>,
  bearer: string = challengerToken,
) =>
  outcomeOf(
    (await rpc(challengerUrl, "tools/call", { name, arguments: args }, bearer))
      .body,
  );

describe("a challenger stage's grant is its tool list", () => {
  test("it is offered exactly the challenger tools: no create_exploration_intent, nothing that stops a worker", async () => {
    const names = await toolNames(challengerUrl, challengerToken);
    expect(names).toEqual([
      "append_suggestion",
      "list_findings",
      "list_intents",
      "list_observations",
      "list_open_questions",
      "read_ancestor_observations",
      "read_constraints",
      "read_drafts",
      "read_facts",
      "read_finding",
      "read_intent",
      "read_node_observations",
      "read_observation",
      "read_surface",
      "read_task",
      "save_draft",
    ]);
    for (const forbidden of [
      "create_exploration_intent",
      "close_draft",
      "record_round_disposition",
      "record_observation",
      "update_finding",
    ])
      expect(names).not.toContain(forbidden);
  });

  test("its credential is refused at the planner endpoint, and a round's at its own", async () => {
    const asPlanner = await rpc(plannerUrl, "tools/list", {}, challengerToken);
    expect(asPlanner.status).toBe(401);
    const asChallenger = await rpc(
      challengerUrl,
      "tools/list",
      {},
      chainRoundToken,
    );
    expect(asChallenger.status).toBe(401);
  });

  test("naming create_exploration_intent on its own endpoint reaches no such tool and creates nothing", async () => {
    const before = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        store.intentsForGoal(GOAL_CHAIN),
      ),
    );
    const response = await rpc(
      challengerUrl,
      "tools/call",
      {
        name: "create_exploration_intent",
        arguments: {
          operation_id: "op-sneak",
          question: "Can a challenger create an intent?",
          anchor_observation_ids: [],
          addresses_dimension: null,
        },
      },
      challengerToken,
    );
    const result = response.body?.["result"] as
      { isError?: boolean } | undefined;
    expect(
      response.body?.["error"] !== undefined || result?.isError === true,
    ).toBe(true);
    const after = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        store.intentsForGoal(GOAL_CHAIN),
      ),
    );
    expect(after.length).toBe(before.length);
  });

  test("it saves drafts up to the round's limit, suggests on none of its own, and the main agent promotes and closes them", async () => {
    const draft = (n: number) =>
      callChallenger("save_draft", {
        operation_id: `op-draft-${String(n)}`,
        thesis: `Thesis ${String(n)}`,
        conditions: "buyer-a, lab",
        requests: "POST /redeem twice",
        why_new: "nobody tried two carts",
      });
    const first = await draft(1);
    expect(first.isError).toBe(false);
    expect(first.data["saved"]).toBe(1);
    expect(first.data["limit"]).toBe(2);
    // A retry replays: nothing saved twice.
    const again = await draft(1);
    expect(again.data["replayed"]).toBe(true);
    expect(again.data["limit"]).toBe(2);
    expect(again.data["limit"]).toBe(2);
    expect((await draft(2)).isError).toBe(false);
    const third = await draft(3);
    expect(third.isError).toBe(true);
    expect(third.data["reason"]).toBe("budget_spent");

    const own = await callChallenger("append_suggestion", {
      operation_id: "op-suggest-own",
      draft_id: first.data["draft_id"],
      text: "narrow it",
    });
    expect(own.isError).toBe(true);
    expect(own.data["reason"]).toBe("own_draft");

    // The stage ends: its writes are refused durably, before any credential is revoked.
    await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        store.finishStage(ROUND_CHAIN, 1, "done", null),
      ),
    );
    const late = await draft(4);
    expect(late.isError).toBe(true);
    expect(late.data["reason"]).toBe("stale");

    // The main agent reads the drafts and promotes one with approval and a worker from the
    // stage that drafted it; it closes the other citing an attempt.
    const read = await callPlanner("read_drafts", {}, chainRoundToken);
    const drafts = read.data["drafts"] as Array<{ draft_id: string }>;
    expect(drafts).toHaveLength(2);
    const promoted = await callPlanner(
      "create_exploration_intent",
      {
        operation_id: "op-promote-1",
        question: "Does a second cart reuse the coupon?",
        anchor_observation_ids: [],
        addresses_dimension: null,
        from_draft_id: drafts[0]?.draft_id,
        note: "Kept it, narrowed to the checkout.",
        needs_approval: true,
        approval_reason: "it changes an order",
        worker_stages: [1],
      },
      chainRoundToken,
    );
    expect(promoted.isError).toBe(false);
    expect(promoted.data["status"]).toBe("proposed");
    const wrongWorker = await callPlanner(
      "create_exploration_intent",
      {
        operation_id: "op-promote-bad",
        question: "Another?",
        anchor_observation_ids: [],
        addresses_dimension: null,
        worker_stages: [7],
      },
      chainRoundToken,
    );
    expect(wrongWorker.isError).toBe(true);
    expect(wrongWorker.data["reason"]).toBe("worker_stage");
    // A reason of three words is not specific (thin briefing 4): refused, nothing closed.
    const vague = await callPlanner(
      "close_draft",
      {
        operation_id: "op-close-vague",
        draft_id: drafts[1]?.draft_id,
        attempt_ids: [ATTEMPT.attemptId],
        conditions: "buyer-a, lab, read-only",
        reason: "already   covered\n there",
      },
      chainRoundToken,
    );
    expect(vague.isError).toBe(true);
    expect(vague.data["reason"]).toBe("invalid");
    expect(String(vague.data["detail"])).toContain("at least four words");
    // Longer than later rounds read (D review 2, L2): refused, nothing closed.
    const tooLong = await callPlanner(
      "close_draft",
      {
        operation_id: "op-close-long",
        draft_id: drafts[1]?.draft_id,
        attempt_ids: [ATTEMPT.attemptId],
        conditions: "buyer-a, lab, read-only",
        reason: `${"word ".repeat(200)}It does not cover admins.`,
      },
      chainRoundToken,
    );
    expect(tooLong.isError).toBe(true);
    expect(tooLong.data["reason"]).toBe("invalid");
    expect(String(tooLong.data["detail"])).toContain("at most 1000");
    const closed = await callPlanner(
      "close_draft",
      {
        operation_id: "op-close-2",
        draft_id: drafts[1]?.draft_id,
        attempt_ids: [ATTEMPT.attemptId],
        conditions: "buyer-a, lab, read-only",
        reason: "attempt-1 tested exactly this",
      },
      chainRoundToken,
    );
    // attempt-1 is under another goal, so citing it is refused, with its own reason.
    expect(closed.isError).toBe(true);
    expect(closed.data["reason"]).toBe("citation");

    const intents = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        store.intentsForGoal(GOAL_CHAIN),
      ),
    );
    expect(intents).toHaveLength(1);
    expect(intents[0]?.status).toBe("proposed");
    expect(intents[0]?.promotion?.approvalBy).toBe("main_agent");
    expect(intents[0]?.promotion?.approvalReason).toBe("it changes an order");
    expect(intents[0]?.workers).toEqual([
      {
        definitionId: "worker",
        pill: { harness: "pi", model: "gpt-6.1-terra", thinking: null },
        from: "stage",
        stage: 1,
      },
    ]);
  });
});

/* ── A challenger stage on Pi (goal port P3) ─────────────────────────────────── */

const hasPi = spawnSync("pi", ["--version"], { stdio: "ignore" }).status === 0;
const GOAL_PI = "goal-pi";
const ROUND_PI = "rnd-pi";

/**
 * A challenger stage that runs on Pi gets its tools through `piBitTools.extension.ts`, which
 * lists them at load with the stage's credential: so what the model is offered is exactly the
 * challenger endpoint's list, from Pi's own side, and nothing of the main agent's. Revoking
 * the credential — what a stage's scope does when it ends — leaves the Pi process with a
 * token bit refuses. Real `pi --mode rpc` on the scripted fake model.
 */
describe.skipIf(!hasPi)("a challenger stage on Pi (goal port P3)", () => {
  test("Pi offers the model exactly the challenger's tools, a call writes a draft under the stage, and once the credential is revoked a call is refused", async () => {
    const model = await startFakeModel();
    const piRoot = mkdtempSync(join(tmpdir(), "bit-challenger-pi-"));
    const agentDir = join(piRoot, "agent");
    const work = join(piRoot, "work");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(agentDir, "models.json"), fakeModelsJson(model.url));
    const harnessScope = await Effect.runPromise(Scope.make());
    const grantScope = await Effect.runPromise(Scope.make());
    try {
      const context = await Effect.runPromise(
        Layer.buildWithScope(
          piHarness({
            instanceId: InstanceId.make("pi-test"),
            displayName: "Pi test",
            agentDir,
            recordDirectory: join(piRoot, "records"),
            stopBounds: { terminateGrace: 1_000, killGrace: 1_000, poll: 25 },
          }),
          harnessScope,
        ),
      );
      const harness = Context.get(context, AgentHarness);
      // A round of its own, its challenger stage running on Pi, so the other tests' drafts
      // do not count against this stage's limit; and the stage's own credential, in a scope
      // this test closes, as a stage's scope does.
      const token = await runtime.runPromise(
        Effect.gen(function* () {
          const credentials = yield* McpCredentials;
          const store = yield* ObservationStore;
          yield* openStartedGoal(store, HOST, {
            operationId: "op-open-goal-pi",
            goalId: GOAL_PI,
            title: "A goal whose challenger runs on Pi.",
          });
          const round = yield* store.openRound(HOST, {
            goalId: GOAL_PI,
            roundId: ROUND_PI,
            budget: 2,
            harnessInstanceId: null,
            providerId: null,
            modelId: null,
            harnessSessionId: null,
            chain: {
              plannerChain: [
                {
                  definitionId: "challenger",
                  brief: "Narrow it.",
                  pill: {
                    harness: "pi-test",
                    model: "fake/fake-1",
                    thinking: null,
                  },
                },
                {
                  definitionId: "main-agent",
                  brief: "",
                  pill: { harness: null, model: null, thinking: null },
                },
              ],
              intentsPerRound: 2,
              requireApproval: false,
              endAsNotMetAfter: 2,
              defaultWorker: {
                definitionId: "worker",
                pill: { harness: null, model: null, thinking: null },
              },
            },
          });
          yield* store.startStage(ROUND_PI, 1, {
            harnessSessionId: "ses_pi_challenger",
            instanceId: "pi-test",
            providerId: "fake",
            modelId: "fake-1",
            thinking: null,
            message: "the stage's message",
            givenDrafts: 0,
            givenSuggestions: 0,
          });
          const issued = yield* credentials
            .issue({
              _tag: "challenger",
              targetId: TARGET,
              goalId: GOAL_PI,
              roundId: ROUND_PI,
              stage: 1,
              roundFence: round.writeFence,
            })
            .pipe(Scope.provide(grantScope));
          return Redacted.value(issued.token);
        }),
      );
      const ref = await Effect.runPromise(
        harness.createSession({
          title: "challenger on Pi",
          model: "fake/fake-1",
          directory: work,
          sessionId: harness.newSessionId(),
          multiTurn: true,
        }),
      );
      await Effect.runPromise(
        harness.registerMcpServer(ref.id, "bit-rnd-pi-s1", {
          url: challengerUrl,
          headers: { authorization: Redacted.make(`Bearer ${token}`) },
          directory: work,
        }),
      );
      const script = (steps: readonly unknown[]) =>
        `SCRIPT:${JSON.stringify(steps)}`;
      await Effect.runPromise(
        harness.prompt(
          ref.id,
          script([
            {
              tool: "bit_save_draft",
              args: {
                operation_id: "op-pi-draft",
                thesis: "A coupon applies twice when two carts race.",
                conditions: "Two sessions on one account.",
                requests: "Two concurrent POST /checkout with the same code.",
                why_new: "No attempt raced two carts.",
              },
            },
            { text: "drafted" },
          ]),
        ),
      );
      await Effect.runPromise(harness.waitForIdle(ref.id));

      // From Pi's side: the tools it offered the model.
      const offered = (model.requests.at(-1)?.tools ?? [])
        .filter((name) => name.startsWith("bit_"))
        .sort();
      expect(offered).toEqual(
        ROLE_TOOLS.challenger.map((name) => `bit_${name}`).sort(),
      );
      expect(offered).not.toContain("bit_create_exploration_intent");
      const drafts = await runtime.runPromise(
        Effect.flatMap(ObservationStore, (store) =>
          store.roundDrafts(ROUND_PI),
        ),
      );
      expect(
        drafts.some(
          (draft) =>
            draft.thesis === "A coupon applies twice when two carts race." &&
            draft.stage === 1,
        ),
      ).toBe(true);

      // The stage ends: its credential is revoked. The Pi process still holds the token,
      // and bit refuses it.
      await Effect.runPromise(Scope.close(grantScope, Exit.void));
      await Effect.runPromise(
        harness.prompt(
          ref.id,
          script([{ tool: "bit_read_drafts", args: {} }, { text: "read" }]),
          { _tag: "steer", urgency: "queued", messageId: "msg-after" },
        ),
      );
      await Effect.runPromise(harness.waitForIdle(ref.id));
      const lastTool = model.requests
        .at(-1)
        ?.messages.filter((message) => message.role === "tool")
        .at(-1);
      expect(lastTool?.text ?? "").toContain("401");
    } finally {
      await Effect.runPromise(Scope.close(grantScope, Exit.void));
      await Effect.runPromise(Scope.close(harnessScope, Exit.void));
      await model.stop();
      rmSync(piRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

/* ── The main agent on Pi: planner questions and notes (goal port P4) ────────── */

const GOAL_PI_MAIN = "goal-pi-main";
const ROUND_PI_MAIN = "rnd-pi-main";

/**
 * Slice 4b's main-agent tools reach a main stage that runs on Pi through the extension, by
 * the same `tools/list` as every other role's: `ask_operator` and `resolve_planner_note` are
 * offered, the goal agent's `send_planner_note` and `answer_planner_question` are not. The
 * model asks the operator a question and declines the round's note, and both land in the
 * store under the round. Real `pi --mode rpc` on the scripted fake model.
 */
describe.skipIf(!hasPi)("the main agent on Pi (goal port P4)", () => {
  test("Pi offers the main agent's tools, ask_operator writes a planner question, and resolve_planner_note resolves the round's note", async () => {
    const model = await startFakeModel();
    const piRoot = mkdtempSync(join(tmpdir(), "bit-main-pi-"));
    const agentDir = join(piRoot, "agent");
    const work = join(piRoot, "work");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(agentDir, "models.json"), fakeModelsJson(model.url));
    const harnessScope = await Effect.runPromise(Scope.make());
    const grantScope = await Effect.runPromise(Scope.make());
    try {
      const context = await Effect.runPromise(
        Layer.buildWithScope(
          piHarness({
            instanceId: InstanceId.make("pi-test"),
            displayName: "Pi test",
            agentDir,
            recordDirectory: join(piRoot, "records"),
            stopBounds: { terminateGrace: 1_000, killGrace: 1_000, poll: 25 },
          }),
          harnessScope,
        ),
      );
      const harness = Context.get(context, AgentHarness);
      // A goal with one note waiting, then a round that takes it, its main agent on Pi.
      const { token, noteId } = await runtime.runPromise(
        Effect.gen(function* () {
          const credentials = yield* McpCredentials;
          const store = yield* ObservationStore;
          yield* openStartedGoal(store, HOST, {
            operationId: "op-open-goal-pi-main",
            goalId: GOAL_PI_MAIN,
            title: "A goal whose main agent runs on Pi.",
          });
          const note = yield* store.sendNote(
            {
              callerScope: `${TARGET}/goal/${GOAL_PI_MAIN}`,
              targetId: TARGET,
              goalId: GOAL_PI_MAIN,
            },
            {
              operationId: "op-note-pi",
              text: "Try the refund path.",
              intentIds: [],
            },
          );
          const round = yield* store.openRound(HOST, {
            goalId: GOAL_PI_MAIN,
            roundId: ROUND_PI_MAIN,
            budget: 1,
            harnessInstanceId: "pi-test",
            providerId: "fake",
            modelId: "fake-1",
            harnessSessionId: "ses_pi_main",
          });
          const issued = yield* credentials
            .issue({
              _tag: "round",
              targetId: TARGET,
              goalId: GOAL_PI_MAIN,
              roundId: ROUND_PI_MAIN,
              roundFence: round.writeFence,
            })
            .pipe(Scope.provide(grantScope));
          return { token: Redacted.value(issued.token), noteId: note.noteId };
        }),
      );
      const ref = await Effect.runPromise(
        harness.createSession({
          title: "main agent on Pi",
          model: "fake/fake-1",
          directory: work,
          sessionId: harness.newSessionId(),
          multiTurn: true,
        }),
      );
      await Effect.runPromise(
        harness.registerMcpServer(ref.id, "bit-rnd-pi-main", {
          url: plannerUrl,
          headers: { authorization: Redacted.make(`Bearer ${token}`) },
          directory: work,
        }),
      );
      const script = (steps: readonly unknown[]) =>
        `SCRIPT:${JSON.stringify(steps)}`;
      await Effect.runPromise(
        harness.prompt(
          ref.id,
          script([
            {
              tool: "bit_ask_operator",
              args: {
                operation_id: "op-pi-ask",
                question: "Is the refund endpoint in scope?",
                suggested_answers: ["Yes", "No"],
                why: "Two drafts depend on it.",
              },
            },
            {
              tool: "bit_resolve_planner_note",
              args: {
                operation_id: "op-pi-resolve",
                note_id: noteId,
                outcome: "declined",
                reason:
                  "The refund path is out of scope until the operator answers.",
              },
            },
            { text: "asked and resolved" },
          ]),
        ),
      );
      await Effect.runPromise(harness.waitForIdle(ref.id));

      const offered = (model.requests.at(-1)?.tools ?? [])
        .filter((name) => name.startsWith("bit_"))
        .sort();
      expect(offered).toEqual(
        offeredTools("main", false)
          .map((name) => `bit_${name}`)
          .sort(),
      );
      expect(offered).toContain("bit_ask_operator");
      expect(offered).toContain("bit_resolve_planner_note");
      expect(offered).not.toContain("bit_send_planner_note");
      expect(offered).not.toContain("bit_answer_planner_question");

      const stored = await runtime.runPromise(
        Effect.gen(function* () {
          const store = yield* ObservationStore;
          return {
            questions: yield* store.plannerQuestions(GOAL_PI_MAIN),
            notes: yield* store.plannerNotes(GOAL_PI_MAIN),
          };
        }),
      );
      expect(
        stored.questions.map((question) => [
          question.question,
          question.roundId,
          question.state,
        ]),
      ).toEqual([["Is the refund endpoint in scope?", ROUND_PI_MAIN, "open"]]);
      expect(
        stored.notes.map((note) => [
          note.noteId,
          note.state,
          note.resolution?.reason,
        ]),
      ).toEqual([
        [
          noteId,
          "declined",
          "The refund path is out of scope until the operator answers.",
        ],
      ]);
    } finally {
      await Effect.runPromise(Scope.close(grantScope, Exit.void));
      await Effect.runPromise(Scope.close(harnessScope, Exit.void));
      await model.stop();
      rmSync(piRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

/* ── The goal chat on Pi: notes, answers and the question tool (goal port P4) ── */

const GOAL_PI_CHAT = "goal-pi-chat";
const ROUND_PI_CHAT = "rnd-pi-chat";

/**
 * A goal conversation on Pi: the goal agent is offered its role's tools — slice 4b's
 * `send_planner_note` and `answer_planner_question` among them, the main agent's
 * `ask_operator` not — and Pi's own question tool, `ask_user_question`, because the goal chat
 * docks questions. Answer's brief, delivered into the live session as bit's tagged message,
 * comes back from **Pi's own transcript** as bit's line naming the question, never as the
 * operator's words. Real `pi --mode rpc` on the scripted fake model.
 */
describe.skipIf(!hasPi)("the goal chat on Pi (goal port P4)", () => {
  test("Pi offers the goal agent's tools and its question tool, a note it sends is stored, and Answer's brief replays from Pi's transcript as bit's", async () => {
    const model = await startFakeModel();
    const piRoot = mkdtempSync(join(tmpdir(), "bit-goal-pi-"));
    const agentDir = join(piRoot, "agent");
    const work = join(piRoot, "work");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(agentDir, "models.json"), fakeModelsJson(model.url));
    const harnessScope = await Effect.runPromise(Scope.make());
    const grantScope = await Effect.runPromise(Scope.make());
    try {
      const context = await Effect.runPromise(
        Layer.buildWithScope(
          piHarness({
            instanceId: InstanceId.make("pi-test"),
            displayName: "Pi test",
            agentDir,
            recordDirectory: join(piRoot, "records"),
            stopBounds: { terminateGrace: 1_000, killGrace: 1_000, poll: 25 },
          }),
          harnessScope,
        ),
      );
      const harness = Context.get(context, AgentHarness);
      const { token, goalUrl, asked } = await runtime.runPromise(
        Effect.gen(function* () {
          const credentials = yield* McpCredentials;
          const store = yield* ObservationStore;
          const endpoint = yield* ControlPlaneEndpoint;
          yield* openStartedGoal(store, HOST, {
            operationId: "op-open-goal-pi-chat",
            goalId: GOAL_PI_CHAT,
            title: "A goal whose chat runs on Pi.",
          });
          const round = yield* store.openRound(HOST, {
            goalId: GOAL_PI_CHAT,
            roundId: ROUND_PI_CHAT,
            budget: 1,
            harnessInstanceId: null,
            providerId: null,
            modelId: null,
            harnessSessionId: null,
          });
          const question = yield* store.askOperator(
            {
              callerScope: `${TARGET}/round/${ROUND_PI_CHAT}`,
              targetId: TARGET,
              goalId: GOAL_PI_CHAT,
              roundId: ROUND_PI_CHAT,
              roundFence: round.writeFence,
            },
            {
              operationId: "op-pi-chat-q",
              question: "Is acct_7731 a test account?",
              suggestedAnswers: ["Yes", "No"],
              why: "It decides the drafts.",
              intentIds: [],
            },
          );
          const issued = yield* credentials
            .issue({
              _tag: "goal",
              targetId: TARGET,
              goalId: GOAL_PI_CHAT,
              goalSessionId: GOAL_PI_CHAT,
            })
            .pipe(Scope.provide(grantScope));
          return {
            token: Redacted.value(issued.token),
            goalUrl: endpoint.goalMcpUrl,
            asked: question,
          };
        }),
      );
      const ref = await Effect.runPromise(
        harness.createSession({
          title: "goal chat on Pi",
          model: "fake/fake-1",
          directory: work,
          sessionId: harness.newSessionId(),
          multiTurn: true,
          operatorQuestions: true,
        }),
      );
      await Effect.runPromise(
        harness.registerMcpServer(ref.id, `bit-${GOAL_PI_CHAT}`, {
          url: goalUrl,
          headers: { authorization: Redacted.make(`Bearer ${token}`) },
          directory: work,
        }),
      );
      const script = (steps: readonly unknown[]) =>
        `SCRIPT:${JSON.stringify(steps)}`;
      // The operator's first message, as the goal chat sends it: the opening in bit's tag,
      // the operator's words after it.
      await Effect.runPromise(
        harness.prompt(
          ref.id,
          goalOpeningMessage(GOAL_OPENING, {
            goalId: GOAL_PI_CHAT,
            targetName: "Acme",
            objective: "A goal whose chat runs on Pi.",
            message: script([
              {
                tool: "bit_send_planner_note",
                args: {
                  operation_id: "op-pi-chat-note",
                  text: "Try the refund path.",
                },
              },
              { text: "sent the note" },
              { text: "I will ask you about it" },
            ]),
          }),
        ),
      );
      await Effect.runPromise(harness.waitForIdle(ref.id));
      const offered = (model.requests.at(-1)?.tools ?? [])
        .filter(
          (name) => name.startsWith("bit_") || name === "ask_user_question",
        )
        .sort();
      expect(offered).toEqual(
        [
          ...ROLE_TOOLS.goal.map((name) => `bit_${name}`),
          "ask_user_question",
        ].sort(),
      );
      expect(offered).not.toContain("bit_ask_operator");

      // Answer's brief, into the live session as the route sends it: bit's whole message.
      const brief = answerQuestionMessage(
        builtInBrief("answer-question")?.builtIn ?? [],
        {
          questionId: asked.questionId,
          question: "Is acct_7731 a test account?",
          suggestedAnswers: ["Yes", "No"],
          why: "It decides the drafts.",
        },
      );
      await Effect.runPromise(
        harness.prompt(ref.id, brief, {
          _tag: "steer",
          urgency: "queued",
          messageId: "msg-answer",
        }),
      );
      await Effect.runPromise(harness.waitForIdle(ref.id));

      const notes = await runtime.runPromise(
        Effect.flatMap(ObservationStore, (store) =>
          store.plannerNotes(GOAL_PI_CHAT),
        ),
      );
      expect(notes.map((note) => [note.text, note.state])).toEqual([
        ["Try the refund path.", "waiting"],
      ]);

      const view = await Effect.runPromise(
        goalConversationNarration({
          resolver: HarnessResolver.fromEntries([
            { instance: harness.instance, harness },
          ]),
          targetId: TARGET,
          goalId: GOAL_PI_CHAT,
          goalSessionId: GOAL_PI_CHAT,
          recorded: {
            harnessSessionId: ref.id,
            harnessInstanceId: "pi-test",
          },
          liveSessionId: ref.id,
          plannerQuestions: new Map([
            [
              asked.questionId,
              {
                number: asked.number,
                question: "Is acct_7731 a test account?",
              },
            ],
          ]),
        }),
      );
      const rows = view.items
        .filter((item) => item.kind.startsWith("turn."))
        .map((item) => `${item.kind}|${item.headline}`);
      const bit = view.items.find(
        (item) => item.kind === "turn.other" && item.headline === "bit",
      );
      expect(bit?.body).toBe(
        `bit asked the goal agent to answer the planner's question #${String(asked.number)}: “Is acct_7731 a test account?”`,
      );
      // Only the first message is the operator's; the brief is never "You".
      expect(
        rows.filter((row) => row.startsWith("turn.operator")),
      ).toHaveLength(1);
      for (const item of view.items.filter(
        (each) => each.kind === "turn.operator",
      ))
        expect(item.body).not.toMatch(/bit_message|planner's question/);
    } finally {
      await Effect.runPromise(Scope.close(grantScope, Exit.void));
      await Effect.runPromise(Scope.close(harnessScope, Exit.void));
      await model.stop();
      rmSync(piRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

/* ── The goal agent's tools over workers, on Pi (goal port P7, slice 6a) ─────── */

/**
 * A goal-agent session on Pi reads the goal's graph and one of its attempts through bit's
 * Pi extension — over **its own session's** credential — and once that session is ended
 * (its grant revoked) its next call is refused, while another session of the same goal
 * keeps its tools. Real `pi --mode rpc` on the scripted fake model.
 */
describe.skipIf(!hasPi)(
  "the goal agent's tools over workers on Pi (goal port P7)",
  () => {
    test("read_graph and read_attempt answer through the session's credential; End session's revoke refuses its next call and leaves the other session's", async () => {
      const model = await startFakeModel();
      const piRoot = mkdtempSync(join(tmpdir(), "bit-goal-p7-pi-"));
      const agentDir = join(piRoot, "agent");
      const work = join(piRoot, "work");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(work, { recursive: true });
      writeFileSync(join(agentDir, "models.json"), fakeModelsJson(model.url));
      const harnessScope = await Effect.runPromise(Scope.make());
      const grantScope = await Effect.runPromise(Scope.make());
      try {
        const context = await Effect.runPromise(
          Layer.buildWithScope(
            piHarness({
              instanceId: InstanceId.make("pi-test"),
              displayName: "Pi test",
              agentDir,
              recordDirectory: join(piRoot, "records"),
              stopBounds: { terminateGrace: 1_000, killGrace: 1_000, poll: 25 },
            }),
            harnessScope,
          ),
        );
        const harness = Context.get(context, AgentHarness);
        const issue = (goalSessionId: string) =>
          Effect.flatMap(McpCredentials, (credentials) =>
            credentials
              .issue({
                _tag: "goal",
                targetId: TARGET,
                goalId: GOAL,
                goalSessionId,
              })
              .pipe(
                Scope.provide(grantScope),
                Effect.map((issued) => Redacted.value(issued.token)),
              ),
          );
        const { one, two, goalUrl } = await runtime.runPromise(
          Effect.gen(function* () {
            const endpoint = yield* ControlPlaneEndpoint;
            return {
              one: yield* issue("gas_p7_one"),
              two: yield* issue("gas_p7_two"),
              goalUrl: endpoint.goalMcpUrl,
            };
          }),
        );
        const ref = await Effect.runPromise(
          harness.createSession({
            title: "goal-agent session on Pi",
            model: "fake/fake-1",
            directory: work,
            sessionId: harness.newSessionId(),
            multiTurn: true,
            operatorQuestions: true,
          }),
        );
        await Effect.runPromise(
          harness.registerMcpServer(ref.id, "bit-gas_p7_one", {
            url: goalUrl,
            headers: { authorization: Redacted.make(`Bearer ${one}`) },
            directory: work,
          }),
        );
        const script = (steps: readonly unknown[]) =>
          `SCRIPT:${JSON.stringify(steps)}`;
        await Effect.runPromise(
          harness.prompt(
            ref.id,
            goalOpeningMessage(GOAL_OPENING, {
              goalId: GOAL,
              targetName: "Acme",
              objective: "The goal this suite plans.",
              message: script([
                { tool: "bit_read_graph", args: {} },
                {
                  tool: "bit_read_attempt",
                  args: { attempt_id: ATTEMPT.attemptId },
                },
                {
                  tool: "bit_read_observation",
                  args: { observation_id: observationId },
                },
                { text: "read all three" },
              ]),
            }),
          ),
        );
        await Effect.runPromise(harness.waitForIdle(ref.id));
        const offered = (model.requests.at(-1)?.tools ?? [])
          .filter((name) => name.startsWith("bit_"))
          .sort();
        expect(offered).toEqual(
          ROLE_TOOLS.goal.map((name) => `bit_${name}`).sort(),
        );
        for (const tool of [
          "bit_read_graph",
          "bit_read_attempt",
          "bit_message_worker",
          "bit_request_worker_stop",
        ])
          expect(offered).toContain(tool);
        // What the model was handed back: the graph names the attempt, and the attempt read
        // is its own goal's.
        const results = (model.requests.at(-1)?.messages ?? [])
          .filter((message) => message.role !== "user")
          .map((message) => message.text)
          .join("\n");
        expect(results).toContain(ATTEMPT.attemptId);
        expect(results).toContain('"intent_id"');
        // A refusal is the extension's "HTTP 401"; the record's own text names 401s.
        expect(results).not.toMatch(/unauthori[sz]ed|HTTP 401/i);
        // read_observation through Pi's own tool path: the record, then the dimensions it
        // raised with their addresses (G2 fix 2, G2 review 2 L3).
        expect(results).toContain(`### ${observationId} (sequence`);
        expect(results).toContain("untested dimensions it raised (");
        expect(results).toContain(`[${observationId}#`);
        expect(results).toContain('"untested_dimensions"');

        // The picker's End session: this session's grants revoked, the other's kept.
        await runtime.runPromise(
          Effect.flatMap(McpCredentials, (credentials) =>
            credentials.revokeGoalSession("gas_p7_one"),
          ),
        );
        await Effect.runPromise(
          harness.prompt(
            ref.id,
            script([
              { tool: "bit_read_graph", args: {} },
              { text: "after the end" },
            ]),
            { _tag: "steer", urgency: "queued", messageId: "msg-after-end" },
          ),
        );
        await Effect.runPromise(harness.waitForIdle(ref.id));
        const last = model.requests.at(-1)?.messages.at(-1)?.text ?? "";
        expect(last).not.toContain('"intent_id"');
        expect(last).toMatch(/401|unauthori[sz]ed|revoked|not valid|error/i);
        // The other session of the same goal still reads its tools.
        const listed = await rpc(goalUrl, "tools/list", {}, two);
        expect(listed.status).toBe(200);
        const revoked = await rpc(goalUrl, "tools/list", {}, one);
        expect(revoked.status).toBe(401);
      } finally {
        await Effect.runPromise(Scope.close(grantScope, Exit.void));
        await Effect.runPromise(Scope.close(harnessScope, Exit.void));
        await model.stop();
        rmSync(piRoot, { recursive: true, force: true });
      }
    }, 60_000);
  },
);

/* ── Reading and steering attempts (goal-loop slice 5a) ─────────────────────── */

/** Calls one of the butler's tools as ROUND's butler (surface tree ST3b-1). */
const callButler = async (name: string, args: Record<string, unknown>) =>
  outcomeOf(
    (await rpc(butlerUrl, "tools/call", { name, arguments: args }, butlerToken))
      .body,
  );

const callWorker = async (name: string, args: Record<string, unknown>) =>
  outcomeOf(
    (await rpc(workerUrl, "tools/call", { name, arguments: args }, workerToken))
      .body,
  );

describe("read_attempt and list_attempts are scoped in code", () => {
  test("a worker lists its own intent's attempts and no other", async () => {
    const listed = await callWorker("list_attempts", {});
    expect(listed.isError).toBe(false);
    const attempts = listed.data["attempts"] as ReadonlyArray<{
      attempt_id: string;
    }>;
    expect(attempts.map((attempt) => attempt.attempt_id)).toEqual([
      ATTEMPT.attemptId,
    ]);
  });

  test("a worker reads its own intent's attempt, with the transcript said to be unreadable here", async () => {
    const read = await callWorker("read_attempt", {
      attempt_id: ATTEMPT.attemptId,
    });
    expect(read.isError).toBe(false);
    expect(read.data["attempt"]).toMatchObject({
      attempt_id: ATTEMPT.attemptId,
      observation_count: 1,
    });
    expect(read.data["transcript"]).toBe("");
    expect(String(read.data["transcript_note"])).toContain("no harness runs");
    // Each observation names the assets it linked (goal port G1).
    const observations = read.data["observations"] as readonly {
      assets: readonly Record<string, unknown>[];
    }[];
    expect(observations[0]?.assets).toEqual([
      expect.objectContaining({
        identity: "POST http://127.0.0.1:9/login",
        relation: "tested",
      }),
    ]);
  });

  test("a worker reads when its attempt was steered but never the steer's words; the main agent reads them (goal port P5)", async () => {
    const asWorker = await callWorker("read_attempt", {
      attempt_id: ATTEMPT.attemptId,
    });
    expect(asWorker.isError).toBe(false);
    const workerSteers = asWorker.data["steers"] as readonly Record<
      string,
      unknown
    >[];
    expect(workerSteers.length).toBeGreaterThan(0);
    for (const steer of workerSteers) {
      expect(steer["message"]).toBeUndefined();
      expect(typeof steer["delivered_at"]).toBe("string");
    }
    expect(JSON.stringify(asWorker.data)).not.toContain("Stay on /api/v2.");
    const asMain = await callPlanner("read_attempt", {
      attempt_id: ATTEMPT.attemptId,
    });
    expect(
      (asMain.data["steers"] as readonly Record<string, unknown>[]).map(
        (steer) => steer["message"],
      ),
    ).toContain("Stay on /api/v2.");
  });

  test("a worker may not read an attempt of another intent of its own goal; the goal's round may (goal port P5)", async () => {
    const asWorker = await callWorker("read_attempt", {
      attempt_id: "attempt-sibling",
    });
    expect(asWorker.isError).toBe(true);
    expect(asWorker.data).toMatchObject({ reason: "not_yours" });
    const listed = await callWorker("list_attempts", {});
    expect(JSON.stringify(listed.data)).not.toContain("attempt-sibling");
    const asMain = await callPlanner("read_attempt", {
      attempt_id: "attempt-sibling",
    });
    expect(asMain.isError).toBe(false);
  });

  test("a worker may not read another intent's attempt", async () => {
    const read = await callWorker("read_attempt", {
      attempt_id: "attempt-other",
    });
    expect(read.isError).toBe(true);
    expect(read.data).toMatchObject({ reason: "not_yours" });
  });

  test("a round reads its own goal's attempt and not another goal's", async () => {
    const own = await callPlanner("read_attempt", {
      attempt_id: ATTEMPT.attemptId,
    });
    expect(own.isError).toBe(false);
    const other = await callPlanner("read_attempt", {
      attempt_id: "attempt-other",
    });
    expect(other.isError).toBe(true);
    expect(other.data).toMatchObject({ reason: "not_yours" });
  });
});

describe("steer_attempt is the butler's, for its own goal's running workers (surface tree ST3b-1)", () => {
  test("another goal's attempt is refused as such", async () => {
    const steered = await callButler("steer_attempt", {
      operation_id: "op-steer-other",
      attempt_id: "attempt-other",
      message: "Look elsewhere.",
    });
    expect(steered.isError).toBe(true);
    expect(steered.data).toMatchObject({ reason: "other_goal" });
  });

  test("an attempt nobody recorded is refused, and one not running here is not_running", async () => {
    const unknown = await callButler("steer_attempt", {
      operation_id: "op-steer-unknown",
      attempt_id: "attempt-nonesuch",
      message: "Hello.",
    });
    expect(unknown.data).toMatchObject({ reason: "unknown_attempt" });
    // This suite runs no worker, so the goal's own attempt is not running here.
    const idle = await callButler("steer_attempt", {
      operation_id: "op-steer-idle",
      attempt_id: ATTEMPT.attemptId,
      message: "Hello.",
    });
    expect(idle.data).toMatchObject({ reason: "not_running" });
  });

  test("a retry with the same operation_id replays the stored answer, not already_steered", async () => {
    const retried = await callButler("steer_attempt", {
      operation_id: "op-steer-retry",
      attempt_id: ATTEMPT.attemptId,
      message: "Stay on /api/v2.",
    });
    expect(retried.isError).toBe(false);
    expect(retried.data).toMatchObject({
      attempt_id: ATTEMPT.attemptId,
      intent_id: ATTEMPT.intentId,
      delivered: true,
      replayed: true,
    });
    // A new operation in the same round is still the second steer, and refused as such
    // once the attempt runs; here, where nothing runs, it is not_running.
    const fresh = await callButler("steer_attempt", {
      operation_id: "op-steer-new",
      attempt_id: ATTEMPT.attemptId,
      message: "Something else.",
    });
    expect(fresh.data).toMatchObject({ reason: "not_running" });
  });

  test("a challenger has no steer_attempt: not on its endpoint, and refused at the planner's and the butler's", async () => {
    const own = await rpc(
      challengerUrl,
      "tools/call",
      {
        name: "steer_attempt",
        arguments: {
          operation_id: "op-c",
          attempt_id: ATTEMPT.attemptId,
          message: "x",
        },
      },
      challengerToken,
    );
    // An unknown tool: a JSON-RPC error or a tool error, never a success.
    const result = own.body?.["result"] as { isError?: boolean } | undefined;
    expect(own.body?.["error"] !== undefined || result?.isError === true).toBe(
      true,
    );
    const atPlanner = await rpc(
      plannerUrl,
      "tools/call",
      {
        name: "steer_attempt",
        arguments: {
          operation_id: "op-c2",
          attempt_id: ATTEMPT.attemptId,
          message: "x",
        },
      },
      challengerToken,
    );
    expect(atPlanner.status).toBe(401);
    const atButler = await rpc(
      butlerUrl,
      "tools/call",
      {
        name: "steer_attempt",
        arguments: {
          operation_id: "op-c3",
          attempt_id: ATTEMPT.attemptId,
          message: "x",
        },
      },
      challengerToken,
    );
    expect(atButler.status).toBe(401);
  });

  test("a steer waits for the butler to read its task", async () => {
    const registration = await Effect.runPromise(
      taskRegistry.register({
        key: `butler:${ROUND}`,
        role: "butler",
        read: Effect.succeed({ task: { round: ROUND }, fingerprint: "b1" }),
      }),
    );
    try {
      const unread = await callButler("steer_attempt", {
        operation_id: "op-steer-gated",
        attempt_id: ATTEMPT.attemptId,
        message: "Hello.",
      });
      expect(unread.isError).toBe(true);
      expect(unread.data).toMatchObject({ reason: "task_unread" });
    } finally {
      await Effect.runPromise(registration.release);
    }
  });
});

describe("stop_attempt is the butler's, for its own goal's running workers (slice 6c, surface tree ST3b-1)", () => {
  test("another goal's attempt is refused, and nothing is stopped", async () => {
    const before = stopsMade.length;
    const stopped = await callButler("stop_attempt", {
      operation_id: "op-stop-other",
      attempt_id: "attempt-other",
      reason: "Out of scope",
      message: "Stop.",
    });
    expect(stopped.isError).toBe(true);
    expect(stopped.data).toMatchObject({ reason: "other_goal" });
    expect(stopsMade).toHaveLength(before);
  });

  test("an attempt nobody recorded is refused", async () => {
    const unknown = await callButler("stop_attempt", {
      operation_id: "op-stop-unknown",
      attempt_id: "attempt-nonesuch",
      reason: "Looping",
      message: "Stop.",
    });
    expect(unknown.data).toMatchObject({ reason: "unknown_attempt" });
  });

  test("a second stop in the round is refused; a retry of the first replays it", async () => {
    const before = stopsMade.length;
    const again = await callButler("stop_attempt", {
      operation_id: "op-stop-again",
      attempt_id: "attempt-stopped",
      reason: "Looping",
      message: "Stop again.",
    });
    expect(again.isError).toBe(true);
    expect(again.data).toMatchObject({ reason: "already_stopped" });
    const retried = await callButler("stop_attempt", {
      operation_id: "op-stop-retry",
      attempt_id: "attempt-stopped",
      reason: "Out of scope",
      message:
        "STOP-SECRET: you are testing the admin API, which is out of scope.",
    });
    expect(retried.isError).toBe(false);
    expect(retried.data).toMatchObject({
      attempt_id: "attempt-stopped",
      intent_id: "intent-stopped",
      // As the stop recorded it, not `true` whatever happened (goal port W1, B1 review nit).
      message_delivered: false,
      replayed: true,
    });
    expect(stopsMade).toHaveLength(before);
  });

  test("read_attempt says a stopped attempt was stopped by the planner and why, never the message", async () => {
    const read = await callPlanner("read_attempt", {
      attempt_id: "attempt-stopped",
    });
    expect(read.isError).toBe(false);
    expect(read.data).toMatchObject({
      attempt: {
        stopped_by: "planner",
        stopped_by_operator: false,
        stop_reason: "Out of scope",
      },
    });
    expect(JSON.stringify(read.data)).not.toContain("STOP-SECRET");
  });

  test("a reason of more than two words is refused, and nothing is stopped", async () => {
    const before = stopsMade.length;
    const wordy = await callButler("stop_attempt", {
      operation_id: "op-stop-wordy",
      attempt_id: ATTEMPT.attemptId,
      reason: "it is clearly out of scope",
      message: "Stop.",
    });
    expect(wordy.data).toMatchObject({ reason: "invalid_reason" });
    expect(stopsMade).toHaveLength(before);
  });

  test("a running attempt of its own goal is handed to the supervisor with the round, the reason on one line, the message whole and a derived message id", async () => {
    const stopped = await callButler("stop_attempt", {
      operation_id: "op-stop-own",
      attempt_id: ATTEMPT.attemptId,
      reason: "Premise\n disproven",
      message: "Line one.\nLine two.",
    });
    expect(stopped.isError).toBe(false);
    expect(stopped.data).toMatchObject({
      attempt_id: ATTEMPT.attemptId,
      message_delivered: true,
      status: "interrupted",
    });
    const made = stopsMade.at(-1);
    expect(made).toMatchObject({
      targetId: TARGET,
      goalId: GOAL,
      roundId: ROUND,
      attemptId: ATTEMPT.attemptId,
      reason: "Premise disproven",
      message: "Line one.\nLine two.",
      operationId: "op-stop-own",
      // Derived from the butler's own scope: a main agent's old operation id cannot
      // collide with it.
      callerScope: `${TARGET}/butler/${ROUND}`,
      messageId: derivedMessageId(
        `${TARGET}/butler/${ROUND}`,
        "stop_attempt:op-stop-own",
      ),
    });
  });

  test("it waits for the butler to read its task, like every bit write tool (goal port B1)", async () => {
    const before = stopsMade.length;
    const registration = await Effect.runPromise(
      taskRegistry.register({
        key: `butler:${ROUND}`,
        role: "butler",
        read: Effect.succeed({ task: { round: ROUND }, fingerprint: "r1" }),
      }),
    );
    try {
      const unread = await callButler("stop_attempt", {
        operation_id: "op-stop-gated",
        attempt_id: ATTEMPT.attemptId,
        reason: "Looping",
        message: "Stop.",
      });
      expect(unread.isError).toBe(true);
      expect(unread.data).toMatchObject({ reason: "task_unread" });
      expect(stopsMade).toHaveLength(before);
      await Effect.runPromise(
        Effect.ignore(taskRegistry.read(`butler:${ROUND}`)),
      );
      const read = await callButler("stop_attempt", {
        operation_id: "op-stop-gated-2",
        attempt_id: ATTEMPT.attemptId,
        reason: "Looping",
        message: "Stop.",
      });
      expect(read.isError).toBe(false);
      expect(stopsMade).toHaveLength(before + 1);
    } finally {
      await Effect.runPromise(registration.release);
    }
  });

  test("a challenger has no stop_attempt: not on its endpoint, and refused at the planner's", async () => {
    const own = await rpc(
      challengerUrl,
      "tools/call",
      {
        name: "stop_attempt",
        arguments: {
          operation_id: "op-cs",
          attempt_id: ATTEMPT.attemptId,
          reason: "Looping",
          message: "x",
        },
      },
      challengerToken,
    );
    const result = own.body?.["result"] as { isError?: boolean } | undefined;
    expect(own.body?.["error"] !== undefined || result?.isError === true).toBe(
      true,
    );
    const atPlanner = await rpc(
      plannerUrl,
      "tools/call",
      {
        name: "stop_attempt",
        arguments: {
          operation_id: "op-cs2",
          attempt_id: ATTEMPT.attemptId,
          reason: "Looping",
          message: "x",
        },
      },
      challengerToken,
    );
    expect(atPlanner.status).toBe(401);
    const offered = await toolNames(challengerUrl, challengerToken);
    expect(offered).not.toContain("stop_attempt");
  });
});

/* ── The butler's endpoint, and what the main agent lost (surface tree ST3b-1) ── */

describe("the butler's grant is its tool list (surface tree ST3b-1)", () => {
  test("it is offered exactly the butler's tools: nothing that creates an intent, saves a draft or concludes the round", async () => {
    const names = await toolNames(butlerUrl, butlerToken);
    expect(names).toEqual([
      "judge_constraint",
      "list_attempts",
      "merge_path_segments",
      "pause_goal",
      "read_ancestor_observations",
      "read_attempt",
      "read_constraints",
      "read_facts",
      "read_node_observations",
      "read_observation",
      "read_surface",
      "read_task",
      "resolve_planner_note",
      "steer_attempt",
      "stop_attempt",
    ]);
    expect(names).toEqual([...offeredTools("butler", false)].sort());
  });

  test("its credential opens no other endpoint, and no other credential opens its own", async () => {
    for (const url of [plannerUrl, challengerUrl, workerUrl]) {
      const listed = await rpc(url, "tools/list", {}, butlerToken);
      expect([url, listed.status]).toEqual([url, 401]);
      expect(listed.body?.["result"]).toBeUndefined();
    }
    for (const token of [roundToken, challengerToken, workerToken]) {
      expect((await rpc(butlerUrl, "tools/list", {}, token)).status).toBe(401);
      const called = await rpc(
        butlerUrl,
        "tools/call",
        {
          name: "stop_attempt",
          arguments: {
            operation_id: "op-foreign",
            attempt_id: ATTEMPT.attemptId,
            reason: "Looping",
            message: "x",
          },
        },
        token,
      );
      expect(called.status).toBe(401);
    }
    expect((await rpc(butlerUrl, "tools/list", {}, null)).status).toBe(401);
  });

  test("naming the main agent's tools on its own endpoint reaches no such tool and creates nothing", async () => {
    const before = await callPlanner("list_intents", {});
    for (const name of [
      "create_exploration_intent",
      "record_round_disposition",
      "close_draft",
    ]) {
      const called = await rpc(
        butlerUrl,
        "tools/call",
        {
          name,
          arguments: {
            operation_id: `op-butler-${name}`,
            question: "Can a butler plan?",
            rationale: "It cannot.",
            disposition: "waiting",
            nodes: [],
          },
        },
        butlerToken,
      );
      const result = called.body?.["result"] as
        { isError?: boolean } | undefined;
      expect([
        name,
        called.body?.["error"] !== undefined || result?.isError === true,
      ]).toEqual([name, true]);
    }
    const after = await callPlanner("list_intents", {});
    expect(JSON.stringify(after.data)).toBe(JSON.stringify(before.data));
  });

  test("it lists every attempt of its goal and no other goal's, reads one with the steers' words, and is refused another goal's", async () => {
    const listed = await callButler("list_attempts", {});
    expect(listed.isError).toBe(false);
    const ids = (
      listed.data["attempts"] as ReadonlyArray<{ attempt_id: string }>
    ).map((attempt) => attempt.attempt_id);
    expect(ids).toContain(ATTEMPT.attemptId);
    expect(ids).toContain("attempt-stopped");
    expect(ids).not.toContain("attempt-other");
    const read = await callButler("read_attempt", {
      attempt_id: ATTEMPT.attemptId,
    });
    expect(read.isError).toBe(false);
    expect(
      (read.data["steers"] as readonly Record<string, unknown>[]).map(
        (steer) => steer["message"],
      ),
    ).toContain("Stay on /api/v2.");
    const other = await callButler("read_attempt", {
      attempt_id: "attempt-other",
    });
    expect(other.isError).toBe(true);
    expect(other.data).toMatchObject({ reason: "not_yours" });
  });

  test("it reads one of its goal's observations in full, the node reads and the tree", async () => {
    const one = await callButler("read_observation", {
      observation_id: observationId,
    });
    expect(one.isError).toBe(false);
    expect(JSON.stringify(one.data)).toContain(observationId);
    const unknown = await callButler("read_observation", {
      observation_id: "obs-nonesuch",
    });
    expect(unknown.isError).toBe(true);
    const tree = await callButler("read_surface", { depth: 0 });
    expect(tree.isError).toBe(false);
  });
});

describe("the main agent no longer steers or stops (surface tree ST3b-1)", () => {
  test("a main agent that names steer_attempt or stop_attempt from an older conversation is told it is the butler's, and nothing is sent or stopped", async () => {
    const before = stopsMade.length;
    for (const [name, args] of [
      [
        "steer_attempt",
        {
          operation_id: "op-stale-steer",
          attempt_id: ATTEMPT.attemptId,
          message: "Stay on /api/v2.",
        },
      ],
      [
        "stop_attempt",
        {
          operation_id: "op-stale-stop",
          attempt_id: ATTEMPT.attemptId,
          reason: "Looping",
          message: "Stop.",
        },
      ],
    ] as const) {
      const called = await rpc(
        plannerUrl,
        "tools/call",
        { name, arguments: args },
        roundToken,
      );
      // A tool error the model reads, not a transport failure and not "tool not found".
      expect([name, called.status]).toEqual([name, 200]);
      expect(called.body?.["error"]).toBeUndefined();
      const outcome = outcomeOf(called.body);
      expect(outcome.isError).toBe(true);
      expect(outcome.text).toBe(RETIRED_ROLE_TOOLS.main?.[name] ?? "");
      expect(outcome.text).toContain("butler");
      expect(outcome.text).toContain(name);
    }
    expect(stopsMade).toHaveLength(before);
    // Nothing was recorded for the attempt either: its steers are what they were.
    const read = await callPlanner("read_attempt", {
      attempt_id: ATTEMPT.attemptId,
    });
    expect(
      (read.data["steers"] as readonly Record<string, unknown>[]).map(
        (steer) => steer["message"],
      ),
    ).toEqual(["Stay on /api/v2."]);
  });

  test("the answer is the main agent's alone: a challenger naming stop_attempt reaches no such tool, and the planner's other tools are untouched", async () => {
    const own = await rpc(
      challengerUrl,
      "tools/call",
      {
        name: "stop_attempt",
        arguments: {
          operation_id: "op-cs-stale",
          attempt_id: ATTEMPT.attemptId,
          reason: "Looping",
          message: "x",
        },
      },
      challengerToken,
    );
    expect(outcomeOf(own.body).text).not.toContain("butler");
    const listed = await callPlanner("list_intents", {});
    expect(listed.isError).toBe(false);
    // A credential of another role is still refused before any answer.
    const foreign = await rpc(
      plannerUrl,
      "tools/call",
      {
        name: "stop_attempt",
        arguments: {
          operation_id: "op-foreign-stale",
          attempt_id: ATTEMPT.attemptId,
          reason: "Looping",
          message: "x",
        },
      },
      butlerToken,
    );
    expect(foreign.status).toBe(401);
  });
});

/* ── A worker on Pi: its tools and the attempt reads (goal port P5) ──────────── */

/**
 * A worker attempt that runs on Pi gets its tools through `piBitTools.extension.ts`, which
 * lists them at load with the attempt's credential: what the model is offered is exactly the
 * worker endpoint's list — `list_attempts` and `read_attempt` among them, nothing of the
 * planner's — and the reads are scoped in code to the worker's own intent, from Pi's side
 * as from any other. Real `pi --mode rpc` on the scripted fake model.
 */
describe.skipIf(!hasPi)("a worker on Pi (goal port P5)", () => {
  test("Pi offers the model exactly the worker's tools, list_attempts lists its own intent's attempts and read_attempt refuses another intent's", async () => {
    const model = await startFakeModel();
    const piRoot = mkdtempSync(join(tmpdir(), "bit-worker-pi-"));
    const agentDir = join(piRoot, "agent");
    const work = join(piRoot, "work");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(agentDir, "models.json"), fakeModelsJson(model.url));
    const harnessScope = await Effect.runPromise(Scope.make());
    try {
      const context = await Effect.runPromise(
        Layer.buildWithScope(
          piHarness({
            instanceId: InstanceId.make("pi-test"),
            displayName: "Pi test",
            agentDir,
            recordDirectory: join(piRoot, "records"),
            stopBounds: { terminateGrace: 1_000, killGrace: 1_000, poll: 25 },
          }),
          harnessScope,
        ),
      );
      const harness = Context.get(context, AgentHarness);
      const ref = await Effect.runPromise(
        harness.createSession({
          title: "worker on Pi",
          model: "fake/fake-1",
          directory: work,
          sessionId: harness.newSessionId(),
          multiTurn: true,
        }),
      );
      await Effect.runPromise(
        harness.registerMcpServer(ref.id, "bit-attempt-1", {
          url: workerUrl,
          headers: { authorization: Redacted.make(`Bearer ${workerToken}`) },
          directory: work,
        }),
      );
      await Effect.runPromise(
        harness.prompt(
          ref.id,
          `SCRIPT:${JSON.stringify([
            { tool: "bit_list_attempts", args: {} },
            {
              tool: "bit_read_attempt",
              args: { attempt_id: "attempt-other" },
            },
            { text: "read what I may" },
          ])}`,
        ),
      );
      await Effect.runPromise(harness.waitForIdle(ref.id));

      const offered = (model.requests.at(-1)?.tools ?? [])
        .filter((name) => name.startsWith("bit_"))
        .sort();
      expect(offered).toEqual(
        ROLE_TOOLS.worker.map((name) => `bit_${name}`).sort(),
      );
      expect(offered).toContain("bit_read_attempt");
      expect(offered).toContain("bit_list_attempts");
      expect(offered).not.toContain("bit_steer_attempt");
      const results = (model.requests.at(-1)?.messages ?? [])
        .filter((message) => message.role === "tool")
        .map((message) => message.text);
      expect(results).toHaveLength(2);
      expect(results[0]).toContain(ATTEMPT.attemptId);
      expect(results[0]).not.toContain("attempt-other");
      expect(results[1]).toContain("not_yours");
    } finally {
      await Effect.runPromise(Scope.close(harnessScope, Exit.void));
      await model.stop();
      rmSync(piRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

/* ── Custom workers (goal-loop slice 5b) ─────────────────────────────────────── */

describe("the main agent names a worker definition", () => {
  test("list_harnesses lists the target's loaded workers by name; create_exploration_intent takes one, and refuses one not loaded or of another role by name (goal port slice F)", async () => {
    await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        Effect.gen(function* () {
          yield* seedTestAgents(store, TARGET, [
            testWorker("worker-race", "Sends each request twice at once."),
          ]);
        }),
      ).pipe(Effect.orDie),
    );
    const listed = await callPlanner("list_harnesses", {}, chainRoundToken);
    expect(listed.isError).toBe(false);
    expect(listed.data["worker_definitions"]).toEqual([
      {
        id: "worker",
        description:
          "Runs one intent against the target and records what it observed.",
      },
      {
        id: "worker-race",
        description: "Sends each request twice at once.",
      },
    ]);

    for (const [name, words] of [
      [
        "worker-nobody-made",
        "No agent 'worker-nobody-made' is in this target's loaded agent definitions",
      ],
      ["challenger", "is a challenger agent, not a worker"],
    ] as const) {
      const refused = await callPlanner(
        "create_exploration_intent",
        {
          operation_id: `op-definition-${name}`,
          question: `Run as ${name}?`,
          anchor_observation_ids: [],
          addresses_dimension: null,
          worker_definition: name,
        },
        chainRoundToken,
      );
      expect([name, refused.isError, refused.data["reason"]]).toEqual([
        name,
        true,
        "worker_definition",
      ]);
      expect(String(refused.data["detail"])).toContain(words);
    }

    const added = await callPlanner(
      "create_exploration_intent",
      {
        operation_id: "op-definition-race",
        question: "Does a coupon apply twice when both requests race?",
        anchor_observation_ids: [],
        addresses_dimension: null,
        worker_definition: "worker-race",
      },
      chainRoundToken,
    );
    expect(added.isError).toBe(false);
    const stored = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        store.intent(String(added.data["intent_id"])),
      ),
    );
    // The goal's default worker's pill, run as the definition the main agent named.
    expect(stored?.workers).toEqual([
      {
        definitionId: "worker-race",
        pill: { harness: "pi", model: "gpt-5.6-sol", thinking: null },
        from: "default",
        stage: null,
      },
    ]);
  });
});

/* ── Read before build (thin briefing fix 1, M2) ────────────────────────────── */

/**
 * `create_exploration_intent` accepts an anchor, and `close_draft` a cited attempt, only after the read
 * returned it to **this session in this round**. A goal of its own, so no other test's reads
 * count: one observation and one attempt, a chain round whose challenger reads the
 * observation and saves two drafts, then a second round on the same goal.
 */
describe("read before build: create_exploration_intent and close_draft (thin briefing fix 1, M2)", () => {
  const GOAL_GATE = "goal-gate";
  const ROUND_GATE = "rnd-gate";
  const ROUND_GATE_NEXT = "rnd-gate-next";
  const GATE_ATTEMPT: AttemptCaller = {
    _tag: "attempt",
    callerScope: `${TARGET}/attempt-gate`,
    targetId: TARGET,
    intentId: "intent-gate",
    attemptId: "attempt-gate",
    harnessSessionId: "ses_gate_worker",
    workerId: "worker-gate",
    attemptFence: 0,
  };
  let grantScope: Scope.Closeable;
  let gateObservation = "";
  let mainToken = "";
  let stageToken = "";

  const intentCount = () =>
    runtime.runPromise(
      Effect.map(
        Effect.flatMap(ObservationStore, (store) =>
          store.intentsForGoal(GOAL_GATE),
        ),
        (intents) => intents.length,
      ),
    );

  beforeAll(async () => {
    grantScope = await Effect.runPromise(Scope.make());
    const seeded = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const credentials = yield* McpCredentials;
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: GOAL_GATE,
          goal: "Determine whether a coupon can be redeemed twice.",
          intentId: GATE_ATTEMPT.intentId,
          question: "Redeem the same coupon in two carts.",
          attemptId: GATE_ATTEMPT.attemptId,
          workerId: GATE_ATTEMPT.workerId,
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          modelOptions: null,
          harnessSessionId: GATE_ATTEMPT.harnessSessionId,
        });
        const recorded = yield* store.recordObservation(
          GATE_ATTEMPT,
          multiCaseInput({ operationId: "op-gate-observation" }),
        );
        const round = yield* store.openRound(HOST, {
          goalId: GOAL_GATE,
          roundId: ROUND_GATE,
          budget: 2,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
          chain: {
            plannerChain: [
              {
                definitionId: "challenger",
                brief: "Narrow it.",
                pill: { harness: "pi", model: "gpt-6.1-terra", thinking: null },
              },
              {
                definitionId: "main-agent",
                brief: "",
                pill: { harness: null, model: null, thinking: null },
              },
            ],
            intentsPerRound: 2,
            requireApproval: false,
            endAsNotMetAfter: 2,
            defaultWorker: {
              definitionId: "worker",
              pill: { harness: "pi", model: "gpt-5.6-sol", thinking: null },
            },
          },
        });
        yield* store.startStage(ROUND_GATE, 1, {
          harnessSessionId: "ses_gate_challenger",
          instanceId: "pi",
          providerId: "openai",
          modelId: "gpt-6.1-terra",
          thinking: null,
          message: "the stage's message",
          givenDrafts: 0,
          givenSuggestions: 0,
        });
        const stage = yield* credentials
          .issue({
            _tag: "challenger",
            targetId: TARGET,
            goalId: GOAL_GATE,
            roundId: ROUND_GATE,
            stage: 1,
            roundFence: round.writeFence,
          })
          .pipe(Scope.provide(grantScope));
        const main = yield* credentials
          .issue({
            _tag: "round",
            targetId: TARGET,
            goalId: GOAL_GATE,
            roundId: ROUND_GATE,
            roundFence: round.writeFence,
          })
          .pipe(Scope.provide(grantScope));
        return {
          observationId: recorded.observationId,
          stage: Redacted.value(stage.token),
          main: Redacted.value(main.token),
        };
      }),
    );
    gateObservation = seeded.observationId;
    stageToken = seeded.stage;
    mainToken = seeded.main;
  });

  afterAll(async () => {
    await Effect.runPromise(Scope.close(grantScope, Exit.void));
  });

  test("the main agent's tool descriptions state the rule; the challenger's read_observation does not", async () => {
    const described = async (url: string, bearer: string) => {
      const response = await rpc(url, "tools/list", {}, bearer);
      const tools = (
        response.body?.["result"] as
          { tools?: Array<{ name: string; description?: string }> } | undefined
      )?.tools;
      return new Map(
        (tools ?? []).map((tool) => [tool.name, tool.description ?? ""]),
      );
    };
    const main = await described(plannerUrl, mainToken);
    expect(main.get("create_exploration_intent")).toContain(
      "read_observation returned to you in this round",
    );
    expect(main.get("close_draft")).toContain(
      "read_attempt returned to you in this round",
    );
    expect(main.get("close_draft")).toContain(
      "Open the closing-a-draft skill before your first close_draft",
    );
    expect(main.get("read_observation")).toContain(
      "create_exploration_intent accepts an anchor only after this tool returned it to you in this round",
    );
    expect(main.get("read_attempt")).toContain(
      "close_draft and withdraw_intent cite an attempt only after this tool returned it to you in this round",
    );
    const challenger = await described(challengerUrl, stageToken);
    expect(challenger.get("read_observation")).not.toContain(
      "create_exploration_intent",
    );
  });

  test("an unread anchor is refused naming it, even after a challenger of the same round read it, and nothing is added", async () => {
    // Another session reads it: the round's challenger, with its own credential.
    const read = await callChallenger(
      "read_observation",
      { observation_id: gateObservation },
      stageToken,
    );
    expect(read.isError).toBe(false);
    for (const n of [1, 2]) {
      const saved = await callChallenger(
        "save_draft",
        {
          operation_id: `op-gate-draft-${String(n)}`,
          thesis: `Gate thesis ${String(n)}`,
          conditions: "buyer-a, lab",
          requests: "POST /redeem twice",
          why_new: "nobody tried two carts",
        },
        stageToken,
      );
      expect(saved.isError).toBe(false);
    }
    await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        store.finishStage(ROUND_GATE, 1, "done", null),
      ),
    );

    const before = await intentCount();
    const refusedAnchor = await callPlanner(
      "create_exploration_intent",
      {
        operation_id: "op-gate-unread",
        question: "Does the coupon apply in a third cart?",
        anchor_observation_ids: [gateObservation],
        addresses_dimension: null,
      },
      mainToken,
    );
    expect(refusedAnchor.isError).toBe(true);
    expect(refusedAnchor.data["reason"]).toBe("unread");
    expect(String(refusedAnchor.data["detail"])).toBe(
      `Read ${gateObservation} with read_observation before building on it: the briefing line is not the record. Nothing was added.`,
    );
    expect(await intentCount()).toBe(before);
  });

  test("promoting a draft with an unread anchor is refused and leaves the draft unused", async () => {
    const drafts = (await callPlanner("read_drafts", {}, mainToken)).data[
      "drafts"
    ] as Array<{ draft_id: string; intent_id: string | null }>;
    expect(drafts).toHaveLength(2);
    const promoted = await callPlanner(
      "create_exploration_intent",
      {
        operation_id: "op-gate-promote-unread",
        question: "Does the coupon apply in two carts at once?",
        anchor_observation_ids: [gateObservation],
        addresses_dimension: null,
        from_draft_id: drafts[0]?.draft_id,
        note: "Kept it.",
      },
      mainToken,
    );
    expect(promoted.isError).toBe(true);
    expect(promoted.data["reason"]).toBe("unread");
    const after = (await callPlanner("read_drafts", {}, mainToken)).data[
      "drafts"
    ] as Array<{ draft_id: string; intent_id: string | null }>;
    expect(after.map((draft) => String(draft.intent_id))).toEqual([
      "null",
      "null",
    ]);
  });

  test("an unread cited attempt is refused naming it, and nothing is closed", async () => {
    const drafts = (await callPlanner("read_drafts", {}, mainToken)).data[
      "drafts"
    ] as Array<{ draft_id: string }>;
    const closed = await callPlanner(
      "close_draft",
      {
        operation_id: "op-gate-close-unread",
        draft_id: drafts[1]?.draft_id,
        attempt_ids: [GATE_ATTEMPT.attemptId],
        conditions: "buyer-a, lab, read-only",
        reason: "attempt-gate redeemed the same coupon in two carts already",
      },
      mainToken,
    );
    expect(closed.isError).toBe(true);
    expect(closed.data["reason"]).toBe("unread");
    expect(String(closed.data["detail"])).toBe(
      `Read ${GATE_ATTEMPT.attemptId} with read_attempt before citing it: a closure rests on what the attempt did, not on its line. Nothing was closed.`,
    );
  });

  test("after the reads, the same promotion and the same closure are accepted", async () => {
    const drafts = (await callPlanner("read_drafts", {}, mainToken)).data[
      "drafts"
    ] as Array<{ draft_id: string }>;
    expect(
      (
        await callPlanner(
          "read_observation",
          { observation_id: gateObservation },
          mainToken,
        )
      ).isError,
    ).toBe(false);
    const promoted = await callPlanner(
      "create_exploration_intent",
      {
        operation_id: "op-gate-promote-read",
        question: "Does the coupon apply in two carts at once?",
        anchor_observation_ids: [gateObservation],
        addresses_dimension: null,
        from_draft_id: drafts[0]?.draft_id,
        note: "Kept it.",
      },
      mainToken,
    );
    expect(promoted.isError).toBe(false);
    expect(promoted.data["anchored_to"]).toEqual([gateObservation]);

    expect(
      (
        await callPlanner(
          "read_attempt",
          { attempt_id: GATE_ATTEMPT.attemptId },
          mainToken,
        )
      ).isError,
    ).toBe(false);
    const closed = await callPlanner(
      "close_draft",
      {
        operation_id: "op-gate-close-read",
        draft_id: drafts[1]?.draft_id,
        attempt_ids: [GATE_ATTEMPT.attemptId],
        conditions: "buyer-a, lab, read-only",
        reason: "attempt-gate redeemed the same coupon in two carts already",
      },
      mainToken,
    );
    expect(closed.isError).toBe(false);
  });

  test("a read in the previous round does not count in the next one", async () => {
    const nextToken = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const credentials = yield* McpCredentials;
        yield* store.settleRound(ROUND_GATE, "settled", { _tag: "supervisor" });
        const next = yield* store.openRound(HOST, {
          goalId: GOAL_GATE,
          roundId: ROUND_GATE_NEXT,
          budget: 2,
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          harnessSessionId: "ses_gate_next",
        });
        const issued = yield* credentials
          .issue({
            _tag: "round",
            targetId: TARGET,
            goalId: GOAL_GATE,
            roundId: ROUND_GATE_NEXT,
            roundFence: next.writeFence,
          })
          .pipe(Scope.provide(grantScope));
        return Redacted.value(issued.token);
      }),
    );
    const anchored = {
      operation_id: "op-gate-next",
      question: "Does the coupon apply after the cart is emptied?",
      anchor_observation_ids: [gateObservation],
      addresses_dimension: null,
    };
    const refusedNext = await callPlanner(
      "create_exploration_intent",
      anchored,
      nextToken,
    );
    expect(refusedNext.isError).toBe(true);
    expect(refusedNext.data["reason"]).toBe("unread");
    await callPlanner(
      "read_observation",
      { observation_id: gateObservation },
      nextToken,
    );
    const accepted = await callPlanner(
      "create_exploration_intent",
      anchored,
      nextToken,
    );
    expect(accepted.isError).toBe(false);
  });
});

/* ── The order the waiting intents start in, and withdrawing one (round intentorder) ──── */

describe("set_intent_order and withdraw_intent (round intentorder)", () => {
  const GOAL_ORDER = "goal-order";
  const ROUND_ORDER = "rnd-order";
  const DONE_ATTEMPT = "attempt-order";
  let grantScope: Scope.Closeable;
  let token = "";
  let stage = "";

  const create = async (question: string): Promise<string> => {
    const made = await callPlanner(
      "create_exploration_intent",
      {
        operation_id: `op-${question}`,
        question,
        anchor_observation_ids: [],
        addresses_dimension: null,
      },
      token,
    );
    expect(made.isError).toBe(false);
    return String(made.data["intent_id"]);
  };
  const placesOf = async () => {
    const listed = await callPlanner("list_intents", {}, token);
    return {
      order: listed.data["run_order"],
      places: (listed.data["intents"] as Array<Record<string, unknown>>)
        .filter((intent) => "runs_next" in intent)
        .map((intent) => [intent["intent_id"], intent["runs_next"]] as const)
        .sort((a, b) => Number(a[1]) - Number(b[1])),
    };
  };
  let first = "";
  let second = "";
  let third = "";

  beforeAll(async () => {
    grantScope = await Effect.runPromise(Scope.make());
    const issued = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const credentials = yield* McpCredentials;
        yield* store.seedAttempt({
          targetId: TARGET,
          goalId: GOAL_ORDER,
          goal: "Coupons are single use.",
          intentId: "intent-order-running",
          question: "Redeem a coupon in two carts.",
          attemptId: DONE_ATTEMPT,
          workerId: "worker-order",
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          modelOptions: null,
          harnessSessionId: "ses_order_worker",
        });
        yield* store.claimIntent(HOST, "intent-order-running", DONE_ATTEMPT);
        const round = yield* store.openRound(HOST, {
          goalId: GOAL_ORDER,
          roundId: ROUND_ORDER,
          budget: 6,
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          harnessSessionId: "ses_order",
        });
        const grant = {
          targetId: TARGET,
          goalId: GOAL_ORDER,
          roundId: ROUND_ORDER,
          roundFence: round.writeFence,
        };
        const main = yield* credentials
          .issue({ _tag: "round", ...grant })
          .pipe(Scope.provide(grantScope));
        const challenger = yield* credentials
          .issue({ _tag: "challenger", ...grant, stage: 1 })
          .pipe(Scope.provide(grantScope));
        return {
          main: Redacted.value(main.token),
          challenger: Redacted.value(challenger.token),
        };
      }),
    );
    token = issued.main;
    stage = issued.challenger;
    first = await create("Does the coupon survive a refund?");
    second = await create("Does the coupon apply to a gift card?");
    third = await create("Is the coupon tied to one account?");
  });

  afterAll(async () => {
    await Effect.runPromise(Scope.close(grantScope, Exit.void));
  });

  test("both wait for the main agent to read its task; neither writes anything before", async () => {
    const registration = await Effect.runPromise(
      taskRegistry.register({
        key: `round:${ROUND_ORDER}`,
        role: "main",
        read: Effect.succeed({
          task: { round: ROUND_ORDER },
          fingerprint: "order",
        }),
      }),
    );
    try {
      for (const refusal of [
        await callPlanner(
          "set_intent_order",
          { operation_id: "op-gate-1", intent_ids: [third], reason: "First." },
          token,
        ),
        await callPlanner(
          "withdraw_intent",
          {
            operation_id: "op-gate-2",
            intent_id: third,
            reason: "attempt-order showed the coupon is tied to one account.",
          },
          token,
        ),
      ]) {
        expect(refusal.isError).toBe(true);
        expect(refusal.data).toMatchObject({ reason: "task_unread" });
      }
      expect(await placesOf()).toEqual({
        order: null,
        places: [
          [first, 1],
          [second, 2],
          [third, 3],
        ],
      });
    } finally {
      await Effect.runPromise(registration.release);
    }
  });

  test("the answer is the whole order, unlisted ones after, with what was skipped; list_intents says the same with the round and reason", async () => {
    const saved = await callPlanner(
      "set_intent_order",
      {
        operation_id: "op-order-1",
        intent_ids: [third, "intent-order-running", second],
        reason: "The account tie decides the other two.",
      },
      token,
    );
    expect(saved.isError).toBe(false);
    expect(saved.data["run_order"]).toEqual([
      { intent_id: third, runs_next: 1, listed: true },
      { intent_id: second, runs_next: 2, listed: true },
      { intent_id: first, runs_next: 3, listed: false },
    ]);
    expect(saved.data["awaiting_approval"]).toEqual([]);
    const skipped = saved.data["skipped"] as Array<Record<string, unknown>>;
    expect(skipped.map((each) => each["intent_id"])).toEqual([
      "intent-order-running",
    ]);
    expect(String(skipped[0]?.["why"])).not.toBe("");
    expect(saved.data["replayed"]).toBe(false);
    expect(await placesOf()).toEqual({
      order: { round: 1, reason: "The account tie decides the other two." },
      places: [
        [third, 1],
        [second, 2],
        [first, 3],
      ],
    });
  });

  test("an unknown id, or an id twice, refuses the whole list and the last order stands", async () => {
    const before = await placesOf();
    const unknown = await callPlanner(
      "set_intent_order",
      {
        operation_id: "op-order-unknown",
        intent_ids: [first, "intent_nobody"],
        reason: "First things first.",
      },
      token,
    );
    expect(unknown.isError).toBe(true);
    expect(unknown.data["reason"]).toBe("unknown_intent");
    expect(String(unknown.data["detail"])).toContain("intent_nobody");
    const twice = await callPlanner(
      "set_intent_order",
      {
        operation_id: "op-order-twice",
        intent_ids: [first, first],
        reason: "First things first.",
      },
      token,
    );
    expect(twice.isError).toBe(true);
    expect(String(twice.data["detail"])).toContain(first);
    expect(await placesOf()).toEqual(before);
  });

  test("the reason is one the operator can read: not blank, at most 500 characters", async () => {
    for (const reason of ["   ", "a".repeat(501)]) {
      const refusal = await callPlanner(
        "set_intent_order",
        { operation_id: "op-order-reason", intent_ids: [first], reason },
        token,
      );
      expect(refusal.isError).toBe(true);
      expect(refusal.data["reason"]).toBe("invalid");
      expect(String(refusal.data["detail"])).toContain("the last order stands");
    }
  });

  test("a withdrawal needs a specific reason and a read of what it cites; then the intent is closed by planner and out of the order", async () => {
    const generic = await callPlanner(
      "withdraw_intent",
      {
        operation_id: "op-w-generic",
        intent_id: second,
        reason: "not promising",
      },
      token,
    );
    expect(generic.data["reason"]).toBe("invalid");
    expect(String(generic.data["detail"])).toContain("set_intent_order");

    const cited = {
      intent_id: second,
      reason: "attempt-order showed the coupon is refused on a gift card.",
      attempt_ids: [DONE_ATTEMPT],
    };
    const unread = await callPlanner(
      "withdraw_intent",
      { operation_id: "op-w-unread", ...cited },
      token,
    );
    expect(unread.data["reason"]).toBe("unread");
    expect(String(unread.data["detail"])).toContain(DONE_ATTEMPT);

    expect(
      (await callPlanner("read_attempt", { attempt_id: DONE_ATTEMPT }, token))
        .isError,
    ).toBe(false);
    const withdrawn = await callPlanner(
      "withdraw_intent",
      { operation_id: "op-w-read", ...cited },
      token,
    );
    expect(withdrawn.isError).toBe(false);
    expect(withdrawn.data).toEqual({
      intent_id: second,
      status: "closed_by_planner",
      replayed: false,
    });
    expect((await placesOf()).places).toEqual([
      [third, 1],
      [first, 2],
    ]);
  });

  test("a running intent is not withdrawn: the refusal says whose work stopping is", async () => {
    const refusal = await callPlanner(
      "withdraw_intent",
      {
        operation_id: "op-w-running",
        intent_id: "intent-order-running",
        reason: "The refund answer already covers the second cart.",
      },
      token,
    );
    expect(refusal.isError).toBe(true);
    expect(refusal.data["reason"]).toBe("not_waiting");
    expect(String(refusal.data["detail"])).toContain("butler");
  });

  test("a challenger is told no order: its list_intents has neither the places nor the reason", async () => {
    const listed = await callChallenger("list_intents", {}, stage);
    expect(listed.isError).toBe(false);
    expect(Object.keys(listed.data)).not.toContain("run_order");
    for (const intent of listed.data["intents"] as Array<object>)
      expect(Object.keys(intent)).not.toContain("runs_next");
  });
});

/* ── How a parameter takes "none" (optional nulls, operator 2026-11-27) ──────────── */

describe('none values: absent, null and, for an address, the word "null" (optional nulls)', () => {
  const GOAL_NONE = "goal-none";
  const ROUND_NONE = "rnd-none";
  let grantScope: Scope.Closeable;
  let noneToken = "";

  const intentOf = (intentId: string) =>
    runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) => store.intent(intentId)).pipe(
        Effect.orDie,
      ),
    );

  beforeAll(async () => {
    grantScope = await Effect.runPromise(Scope.make());
    noneToken = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const credentials = yield* McpCredentials;
        yield* openStartedGoal(store, HOST, {
          operationId: "op-open-goal-none",
          goalId: GOAL_NONE,
          title: "A goal whose planner sends none in every spelling.",
        });
        const round = yield* store.openRound(HOST, {
          goalId: GOAL_NONE,
          roundId: ROUND_NONE,
          budget: 10,
          harnessInstanceId: "pi",
          providerId: "zai",
          modelId: "glm-5.3-flash",
          harnessSessionId: "ses_none",
        });
        const issued = yield* credentials
          .issue({
            _tag: "round",
            targetId: TARGET,
            goalId: GOAL_NONE,
            roundId: ROUND_NONE,
            roundFence: round.writeFence,
          })
          .pipe(Scope.provide(grantScope));
        return Redacted.value(issued.token);
      }),
    );
  });

  afterAll(async () => {
    await Effect.runPromise(Scope.close(grantScope, Exit.void));
  });

  const topLevel = (operationId: string, extra: Record<string, unknown>) =>
    callPlanner(
      "create_exploration_intent",
      {
        operation_id: operationId,
        question: `A new top-level direction, sent as ${operationId}.`,
        anchor_observation_ids: [],
        ...extra,
      },
      noneToken,
    );

  test.each([
    ["absent", {}],
    ["null", { addresses_dimension: null }],
    ['"null" (z.ai\'s spelling of null)', { addresses_dimension: "null" }],
    ['" NULL "', { addresses_dimension: " NULL " }],
  ] as const)(
    "create_exploration_intent takes a top-level direction with addresses_dimension %s",
    async (label, extra) => {
      const outcome = await topLevel(`op-none-address-${label.length}`, extra);
      // The refusal's own words on failure, rather than a bare boolean.
      expect(outcome.isError ? outcome.text : "accepted").toBe("accepted");
      expect(outcome.data["top_level"]).toBe(true);
      expect(outcome.data["addresses_dimension_id"]).toBeNull();
      const intent = await intentOf(String(outcome.data["intent_id"]));
      expect(intent?.addressesDimension).toBeNull();
    },
  );

  test("every optional create_exploration_intent parameter takes null as none", async () => {
    const outcome = await topLevel("op-none-all-null", {
      addresses_dimension: null,
      suggested_instance_id: null,
      suggested_model: null,
      suggested_model_options: null,
      from_draft_id: null,
      note: null,
      needs_approval: null,
      approval_reason: null,
      worker_stages: null,
      worker_definition: null,
    });
    expect(outcome.isError ? outcome.text : "accepted").toBe("accepted");
    // Each none reads exactly as leaving it out: open, no draft, no note, default worker.
    expect(outcome.data["status"]).toBe("open");
    const intent = await intentOf(String(outcome.data["intent_id"]));
    expect(intent?.promotion?.draftId).toBeNull();
    expect(intent?.promotion?.note).toBeNull();
    expect(intent?.promotion?.approvalReason).toBeNull();
    expect(intent?.workers).toEqual([]);
    expect(intent?.suggestion).toEqual({
      instanceId: null,
      model: null,
      modelOptions: null,
    });
  });

  test('from_draft_id "null" promotes no draft; note "null" is kept as the text it is', async () => {
    const outcome = await topLevel("op-none-draft-word", {
      from_draft_id: " Null ",
      note: "null",
    });
    expect(outcome.isError).toBe(false);
    const intent = await intentOf(String(outcome.data["intent_id"]));
    expect(intent?.promotion?.draftId).toBeNull();
    // Free text: "null" may be meant, so it is never read as none.
    expect(intent?.promotion?.note).toBe("null");
  });

  test('suggested_instance_id, suggested_model and worker_definition "null" suggest nothing (review L1)', async () => {
    const outcome = await topLevel("op-none-suggest-word", {
      suggested_instance_id: "null",
      suggested_model: " NULL ",
      worker_definition: "Null",
    });
    // Before, "null" was kept as a harness name and every Run was refused harness_not_ready.
    expect(outcome.isError ? outcome.text : "accepted").toBe("accepted");
    const intent = await intentOf(String(outcome.data["intent_id"]));
    expect(intent?.suggestion).toEqual({
      instanceId: null,
      model: null,
      modelOptions: null,
    });
    expect(intent?.workers).toEqual([]);
  });

  test("an address that is a real word other than null is still refused as no address", async () => {
    const outcome = await topLevel("op-none-bad-address", {
      addresses_dimension: "none",
    });
    expect(outcome.isError).toBe(true);
    // The refusal names the way out a model on z.ai has: leave the address out.
    expect(String(outcome.data["detail"])).toContain("send no address at all");
  });

  test("list_intents takes include_finished: null as leaving it out", async () => {
    const outcome = await callPlanner(
      "list_intents",
      { include_finished: null },
      noneToken,
    );
    expect(outcome.isError).toBe(false);
    expect(outcome.data["goal_id"]).toBe(GOAL_NONE);
  });

  test("what create_exploration_intent and list_intents advertise is what they accept: optional, null named once", async () => {
    const response = await rpc(plannerUrl, "tools/list", {}, noneToken);
    const tools =
      (
        response.body?.["result"] as
          | {
              tools?: Array<{
                name: string;
                inputSchema: {
                  properties: Record<string, { anyOf?: unknown[] }>;
                  required?: string[];
                };
              }>;
            }
          | undefined
      )?.tools ?? [];
    const schemaOf = (name: string) =>
      tools.find((each) => each.name === name)?.inputSchema;
    const nulls = (name: string, field: string) =>
      (schemaOf(name)?.properties[field]?.anyOf ?? []).filter(
        (branch) => JSON.stringify(branch) === '{"type":"null"}',
      ).length;
    const addIntent = schemaOf("create_exploration_intent");
    // `nodes` is required and takes no null (surface tree ST2): an intent names its nodes.
    expect(addIntent?.required ?? []).toEqual([
      "operation_id",
      "question",
      "anchor_observation_ids",
      "nodes",
    ]);
    expect(nulls("create_exploration_intent", "nodes")).toBe(0);
    for (const field of [
      "addresses_dimension",
      "suggested_instance_id",
      "suggested_model",
      "suggested_model_options",
      "from_draft_id",
      "note",
      "needs_approval",
      "approval_reason",
      "worker_stages",
      "worker_definition",
      "worker_skills",
    ])
      expect([field, nulls("create_exploration_intent", field)]).toEqual([
        field,
        1,
      ]);
    expect(nulls("list_intents", "include_finished")).toBe(1);
    expect(schemaOf("list_intents")?.required ?? []).toEqual([]);
  });
});

/* ── Worker skills chosen for an intent (findings loop F3) ───────────────────── */

/**
 * `create_exploration_intent`'s `worker_skills`: names of worker skills the target offers **now**, checked
 * in the add's own transaction against the skill records, stored in order, and returned by
 * the planner's intent read. A goal of its own, so its budget is its own.
 */
describe("create_exploration_intent chooses the worker skills an intent's workers get (findings loop F3)", () => {
  const GOAL_SKILLS = "goal-skills";
  const ROUND_SKILLS = "rnd-skills";
  let grantScope: Scope.Closeable;
  let token = "";

  /** One skill record, offered unless it carries a problem. */
  const record = (
    role: "planner" | "worker",
    name: string,
    problem: string | null = null,
  ) => ({
    role,
    folder: name,
    name,
    description: `When to open ${name}.`,
    body: problem === null ? `# ${name}` : "",
    fileText: `---\nname: ${name}\n---\n`,
    problem,
    mark: null,
    loadedAt: 1,
  });

  /** Makes the target's skill records exactly `skills`, as a scan does. */
  const scanned = (skills: ReturnType<typeof record>[]) =>
    runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        store.writeSkillScan(
          { targetId: TARGET, folder: "/somewhere", loadedAt: 1, gone: 0 },
          skills,
        ),
      ).pipe(Effect.orDie),
    );

  const OFFERED = [
    record("worker", "idor-two-accounts"),
    record("worker", "race-window"),
    record("worker", "broken-one", "no description"),
    record("planner", "pick-a-thesis"),
  ];

  const add = (operationId: string, extra: Record<string, unknown>) =>
    callPlanner(
      "create_exploration_intent",
      {
        operation_id: operationId,
        question: `A direction sent as ${operationId}.`,
        anchor_observation_ids: [],
        ...extra,
      },
      token,
    );

  const skillsOf = (intentId: unknown) =>
    runtime.runPromise(
      Effect.map(
        Effect.flatMap(ObservationStore, (store) =>
          store.intent(String(intentId)),
        ),
        (intent) => intent?.workerSkills,
      ).pipe(Effect.orDie),
    );

  const intentCount = () =>
    runtime.runPromise(
      Effect.map(
        Effect.flatMap(ObservationStore, (store) =>
          store.intentsForGoal(GOAL_SKILLS),
        ),
        (intents) => intents.length,
      ).pipe(Effect.orDie),
    );

  beforeAll(async () => {
    grantScope = await Effect.runPromise(Scope.make());
    token = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const credentials = yield* McpCredentials;
        yield* openStartedGoal(store, HOST, {
          operationId: "op-open-goal-skills",
          goalId: GOAL_SKILLS,
          title: "A goal whose planner chooses worker skills.",
        });
        const round = yield* store.openRound(HOST, {
          goalId: GOAL_SKILLS,
          roundId: ROUND_SKILLS,
          budget: 20,
          harnessInstanceId: "pi",
          providerId: "zai",
          modelId: "glm-5.3-flash",
          harnessSessionId: "ses_skills",
        });
        const issued = yield* credentials
          .issue({
            _tag: "round",
            targetId: TARGET,
            goalId: GOAL_SKILLS,
            roundId: ROUND_SKILLS,
            roundFence: round.writeFence,
          })
          .pipe(Scope.provide(grantScope));
        return Redacted.value(issued.token);
      }),
    );
    await scanned(OFFERED);
  });

  afterAll(async () => {
    await scanned([]);
    await Effect.runPromise(Scope.close(grantScope, Exit.void));
  });

  test("offered names are stored in the order given, once each, and list_intents returns them", async () => {
    const added = await add("op-skills-valid", {
      worker_skills: ["race-window", "idor-two-accounts", "race-window"],
    });
    expect(added.isError ? added.text : "accepted").toBe("accepted");
    expect(await skillsOf(added.data["intent_id"])).toEqual([
      "race-window",
      "idor-two-accounts",
    ]);
    const listed = await callPlanner("list_intents", {}, token);
    const intents = listed.data["intents"] as Array<Record<string, unknown>>;
    expect(
      intents.find((each) => each["intent_id"] === added.data["intent_id"])?.[
        "worker_skills"
      ],
    ).toEqual(["race-window", "idor-two-accounts"]);
  });

  test.each([
    ["absent", {}],
    ["null", { worker_skills: null }],
    ["empty", { worker_skills: [] }],
  ] as const)(
    "worker_skills %s gives the intent none",
    async (label, extra) => {
      const added = await add(`op-skills-none-${label}`, extra);
      expect(added.isError ? added.text : "accepted").toBe("accepted");
      expect(await skillsOf(added.data["intent_id"])).toEqual([]);
    },
  );

  test.each([
    ["a name no skill has", "no-such-skill"],
    ["a skill that is not offered", "broken-one"],
    ["a planner skill", "pick-a-thesis"],
  ] as const)(
    "%s is refused with the names it may choose, and nothing is created",
    async (label, name) => {
      const before = await intentCount();
      const refused = await add(`op-skills-refused-${name}`, {
        worker_skills: ["idor-two-accounts", name],
      });
      expect([label, refused.isError, refused.data["reason"]]).toEqual([
        label,
        true,
        "worker_skills",
      ]);
      const detail = String(refused.data["detail"]);
      expect(detail).toContain(`'${name}' is not a worker skill`);
      expect(detail).toContain(
        "worker_skills may name: decode-encoded-value, idor-two-accounts, race-window.",
      );
      expect(detail).not.toContain("pick-a-thesis,");
      expect(detail).toContain("Nothing was created");
      expect(await intentCount()).toBe(before);
      // The whole add rolled back: the same operation id is free for the corrected call.
      const retried = await add(`op-skills-refused-${name}`, {
        worker_skills: ["idor-two-accounts"],
      });
      expect(retried.isError ? retried.text : "accepted").toBe("accepted");
      expect(retried.data["replayed"]).toBe(false);
      expect(await skillsOf(retried.data["intent_id"])).toEqual([
        "idor-two-accounts",
      ]);
    },
  );

  test("an exact retry replays: the same intent, its skills written once — also after the skill is gone", async () => {
    const first = await add("op-skills-replay", {
      worker_skills: ["race-window"],
    });
    expect(first.isError ? first.text : "accepted").toBe("accepted");
    const again = await add("op-skills-replay", {
      worker_skills: ["race-window"],
    });
    expect(again.isError ? again.text : "accepted").toBe("accepted");
    expect(again.data["replayed"]).toBe(true);
    expect(again.data["intent_id"]).toBe(first.data["intent_id"]);
    expect(again.data["intents_added"]).toBe(first.data["intents_added"]);
    // The names were fixed when the intent was created: a later scan does not unmake them,
    // and the replay is answered, not refused, once the skill left the records.
    await scanned([record("worker", "idor-two-accounts")]);
    const later = await add("op-skills-replay", {
      worker_skills: ["race-window"],
    });
    expect(later.isError ? later.text : "accepted").toBe("accepted");
    expect(later.data["replayed"]).toBe(true);
    expect(await skillsOf(first.data["intent_id"])).toEqual(["race-window"]);
    await scanned(OFFERED);
  });

  test("a retry under the same operation id with another skills list is a conflict, and the first list stays (F3 review 1, N1)", async () => {
    const first = await add("op-skills-conflict", {
      worker_skills: ["race-window"],
    });
    expect(first.isError ? first.text : "accepted").toBe("accepted");
    for (const other of [
      { worker_skills: ["idor-two-accounts"] },
      { worker_skills: ["race-window", "idor-two-accounts"] },
      { worker_skills: ["no-such-skill"] },
      {},
    ]) {
      const retried = await add("op-skills-conflict", other);
      expect([retried.isError, retried.data["reason"]]).toEqual([
        true,
        "conflict",
      ]);
      expect(String(retried.data["detail"])).toContain(
        `it created intent ${String(first.data["intent_id"])} with worker_skills [race-window]`,
      );
    }
    expect(await skillsOf(first.data["intent_id"])).toEqual(["race-window"]);
    // The same list still replays, in any spelling of it.
    const same = await add("op-skills-conflict", {
      worker_skills: ["race-window", "race-window"],
    });
    expect(same.data["replayed"]).toBe(true);
  });

  test.each([
    ["the word null", "null"],
    ["the word in another case, padded", " NULL "],
    ["an empty string", ""],
  ] as const)(
    "worker_skills as %s gives the intent none (F3 review 1, L3)",
    async (label, value) => {
      const added = await add(`op-skills-word-${label}`, {
        worker_skills: value,
      });
      expect(added.isError ? added.text : "accepted").toBe("accepted");
      expect(await skillsOf(added.data["intent_id"])).toEqual([]);
    },
  );

  test.each([
    ["a name as a string", "race-window"],
    ["a JSON list as a string", '["race-window"]'],
    ["a number", 3],
    ["a set of keys", { name: "race-window" }],
    ["a list holding a number", ["race-window", 3]],
    ["a list holding an empty name", [""]],
  ] as const)(
    "worker_skills as %s is refused with the names it may be, not by the decoder (F3 review 1, L3)",
    async (label, value) => {
      const before = await intentCount();
      const refused = await add(`op-skills-malformed-${label}`, {
        worker_skills: value,
      });
      expect([label, refused.isError, refused.data["reason"]]).toEqual([
        label,
        true,
        "worker_skills",
      ]);
      const detail = String(refused.data["detail"]);
      expect(detail).toContain("worker_skills is a list of worker skill names");
      expect(detail).toContain(
        "worker_skills may name: decode-encoded-value, idor-two-accounts, race-window.",
      );
      expect(detail).toContain("Nothing was created");
      expect(await intentCount()).toBe(before);
    },
  );

  test("a target that offers no worker skill of its own still offers bit's own, and an intent may name one (encv D6)", async () => {
    await scanned([record("planner", "pick-a-thesis")]);
    const refused = await add("op-skills-none-offered", {
      worker_skills: ["race-window"],
    });
    expect(refused.data["reason"]).toBe("worker_skills");
    expect(String(refused.data["detail"])).toContain(
      "worker_skills may name: decode-encoded-value.",
    );
    const added = await add("op-skills-bit-own", {
      worker_skills: ["decode-encoded-value"],
    });
    expect(added.isError ? added.text : "accepted").toBe("accepted");
    expect(await skillsOf(added.data["intent_id"])).toEqual([
      "decode-encoded-value",
    ]);
    await scanned(OFFERED);
  });

  test("create_exploration_intent's description and parameter say where the names come from", async () => {
    const response = await rpc(plannerUrl, "tools/list", {}, token);
    const tools =
      (
        response.body?.["result"] as
          | {
              tools?: Array<{
                name: string;
                description?: string;
                inputSchema?: {
                  properties: Record<string, { description?: string }>;
                };
              }>;
            }
          | undefined
      )?.tools ?? [];
    const addIntent = tools.find(
      (each) => each.name === "create_exploration_intent",
    );
    expect(addIntent?.description).toContain(
      "worker_skills names the WORKER SKILLS its workers are handed",
    );
    expect(
      addIntent?.inputSchema?.properties["worker_skills"]?.description,
    ).toContain("from the WORKER SKILLS list in your instructions");
  });
});

/* ── register_fact is gone (surface tree ST3b-2) ─────────────────────────────── */

/**
 * No role saves a fact any more. On the worker's, the main agent's and a challenger's
 * endpoints (the goal agent's is in `goalTools.test.ts`) the tool is not listed, and a
 * session that still names it — a resumed one, a reopened one — is answered with what
 * replaces it, as a tool error it can read.
 */
describe("register_fact is gone: not listed, and a stale call names what replaces it (surface tree ST3b-2)", () => {
  const endpoints = () =>
    ({
      worker: [workerUrl, workerToken],
      main: [plannerUrl, roundToken],
      challenger: [challengerUrl, challengerToken],
    }) as const;

  const facts = () =>
    runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        Effect.all({
          page: store.factsForTarget(TARGET),
          revision: store.factsRevision(TARGET),
        }),
      ).pipe(Effect.orDie),
    );

  test.each(["worker", "main", "challenger"] as const)(
    "a %s is not offered it, and its stale call is refused in a sentence and saves nothing",
    async (role) => {
      const [url, token] = endpoints()[role];
      const listed = await rpc(url, "tools/list", {}, token);
      const names = (
        (listed.body?.["result"] as { tools?: { name: string }[] } | undefined)
          ?.tools ?? []
      ).map((tool) => tool.name);
      expect(names).not.toContain("register_fact");

      const before = await facts();
      const called = await rpc(
        url,
        "tools/call",
        {
          name: "register_fact",
          arguments: {
            operation_id: `op-stale-fact-${role}`,
            body: "The limit is 5 logins a minute.",
            why: "It cost an attempt to learn.",
          },
        },
        token,
      );
      // A tool error the model reads, not a transport failure and not "tool not found".
      expect([role, called.status]).toEqual([role, 200]);
      expect(called.body?.["error"]).toBeUndefined();
      const outcome = outcomeOf(called.body);
      expect(outcome.isError).toBe(true);
      expect(outcome.text).toBe(
        RETIRED_ROLE_TOOLS[role]?.["register_fact"] ?? "",
      );
      for (const needle of [
        "register_fact is gone",
        "Nothing was saved.",
        "record_observation",
        "propose_constraint",
      ])
        expect([role, needle, outcome.text.includes(needle)]).toEqual([
          role,
          needle,
          true,
        ]);
      expect(await facts()).toEqual(before);
    },
  );

  test("only a worker is told to use the two tools itself: every other role is told whose they are", () => {
    expect(RETIRED_ROLE_TOOLS.worker?.["register_fact"]).toContain(
      "record it with record_observation",
    );
    expect(RETIRED_ROLE_TOOLS.worker?.["register_fact"]).toContain(
      "propose it with propose_constraint",
    );
    for (const role of ["main", "challenger", "goal"] as const) {
      const sentence = RETIRED_ROLE_TOOLS[role]?.["register_fact"] ?? "";
      // The goal agent saves the operator's own words instead (round savepause1).
      const told =
        role === "goal" ? "save it with save_fact" : "You have neither tool";
      expect([role, sentence.includes(told)]).toEqual([role, true]);
      // And neither is on that role's list, so the sentence is true.
      for (const tool of ["record_observation", "propose_constraint"])
        expect([
          role,
          tool,
          (ROLE_TOOLS[role] as readonly string[]).includes(tool),
        ]).toEqual([role, tool, false]);
    }
  });
});

/* ── The surface reads, and the nodes an intent names (surface tree ST2) ─────── */

/**
 * `read_node_observations` and `read_ancestor_observations` on the endpoints that serve
 * them here — a worker's, a round's, a challenger's (the goal agent's are in
 * `goalTools.test.ts`) — and the rule the main agent's creation tools hold `nodes` to: each
 * names a node of the tree, and a node the round has read.
 *
 * A goal of its own on a host of its own, so what the nodes hold is this block's alone. What
 * a node holds and what the tree looks like are the store's (`surfaceStore.test.ts`); here
 * it is what an agent is answered.
 */
describe("the surface reads, and the nodes an intent names (surface tree ST2)", () => {
  const GOAL_NODES = "goal-nodes";
  const ROUND_NODES = "rnd-nodes";
  const ROUND_NODES_NEXT = "rnd-nodes-next";
  const NODE_HOST = "nodes.test:8080";
  const BASE = `http://${NODE_HOST}`;
  const ORDERS = `GET ${NODE_HOST}/api/orders/{id}`;
  const CART = `POST ${NODE_HOST}/api/cart`;
  const WORKER: AttemptCaller = {
    ...ATTEMPT,
    callerScope: `${TARGET}/attempt-nodes`,
    intentId: "intent-nodes",
    attemptId: "attempt-nodes",
    harnessSessionId: "ses_nodes_worker",
  };
  /** An attempt of another goal that tested the same order. */
  const ELSEWHERE: AttemptCaller = {
    ...ATTEMPT,
    callerScope: `${TARGET}/attempt-nodes-elsewhere`,
    intentId: "intent-nodes-elsewhere",
    attemptId: "attempt-nodes-elsewhere",
    harnessSessionId: "ses_nodes_elsewhere",
  };
  let grantScope: Scope.Closeable;
  let token = "";
  let nodesWorkerToken = "";
  let made = { host: "", first: "", second: "", cart: "", other: "" };

  const callWorker = async (name: string, args: Record<string, unknown>) =>
    outcomeOf(
      (
        await rpc(
          workerUrl,
          "tools/call",
          { name, arguments: args },
          nodesWorkerToken,
        )
      ).body,
    );
  const callChallenger = async (name: string, args: Record<string, unknown>) =>
    outcomeOf(
      (
        await rpc(
          challengerUrl,
          "tools/call",
          { name, arguments: args },
          challengerToken,
        )
      ).body,
    );
  const idsOf = (outcome: ToolOutcome) =>
    (outcome.data["observations"] as Array<Record<string, unknown>>).map(
      (each) => each["observation_id"],
    );
  const create = (
    operationId: string,
    nodes: readonly string[],
    bearer: string = token,
  ) =>
    callPlanner(
      "create_exploration_intent",
      {
        operation_id: operationId,
        question: `A direction sent as ${operationId}.`,
        anchor_observation_ids: [],
        nodes,
      },
      bearer,
    );

  beforeAll(async () => {
    grantScope = await Effect.runPromise(Scope.make());
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const credentials = yield* McpCredentials;
        const seed = (goalId: string, caller: AttemptCaller) =>
          store.seedAttempt({
            targetId: TARGET,
            goalId,
            goal: `What ${goalId} is after on the orders.`,
            intentId: caller.intentId,
            question: "Can one account read another's order?",
            attemptId: caller.attemptId,
            workerId: caller.workerId,
            harnessInstanceId: "pi",
            providerId: "openai",
            modelId: "gpt-5.6-sol",
            modelOptions: null,
            harnessSessionId: caller.harnessSessionId,
          });
        yield* seed(GOAL_NODES, WORKER);
        yield* seed("goal-nodes-elsewhere", ELSEWHERE);
        let operation = 0;
        const observe = (
          caller: AttemptCaller,
          assets: readonly {
            readonly path: string;
            readonly method?: string;
          }[],
        ) =>
          Effect.map(
            store.recordObservation(
              caller,
              multiCaseInput({
                operationId: `op-nodes-observed-${String((operation += 1))}`,
                assets: assets.map((asset) => ({
                  url: `${BASE}${asset.path}`,
                  ...(asset.method === undefined
                    ? {}
                    : { method: asset.method }),
                  relation: "tested" as const,
                })),
              }),
            ),
            (recorded) => recorded.observationId,
          );
        made = {
          host: yield* observe(WORKER, [{ path: "/" }]),
          first: yield* observe(WORKER, [
            { path: "/api/orders/1", method: "GET" },
          ]),
          second: yield* observe(WORKER, [
            { path: "/api/orders/2", method: "GET" },
          ]),
          cart: yield* observe(WORKER, [{ path: "/api/cart", method: "POST" }]),
          other: yield* observe(ELSEWHERE, [
            { path: "/api/orders/1", method: "GET" },
          ]),
        };
        const round = yield* store.openRound(HOST, {
          goalId: GOAL_NODES,
          roundId: ROUND_NODES,
          budget: 20,
          harnessInstanceId: "pi",
          providerId: "zai",
          modelId: "glm-5.3-flash",
          harnessSessionId: "ses_nodes",
        });
        token = Redacted.value(
          (yield* credentials
            .issue({
              _tag: "round",
              targetId: TARGET,
              goalId: GOAL_NODES,
              roundId: ROUND_NODES,
              roundFence: round.writeFence,
            })
            .pipe(Scope.provide(grantScope))).token,
        );
        nodesWorkerToken = Redacted.value(
          (yield* credentials
            .issue({
              _tag: "attempt",
              targetId: TARGET,
              intentId: WORKER.intentId,
              attemptId: WORKER.attemptId,
              harnessSessionId: WORKER.harnessSessionId,
              workerId: WORKER.workerId,
              attemptFence: 0,
            })
            .pipe(Scope.provide(grantScope))).token,
        );
      }).pipe(Effect.orDie),
    );
  });

  afterAll(async () => {
    await Effect.runPromise(Scope.close(grantScope, Exit.void));
  });

  // First, while this round has read nothing.
  test("an intent names nodes the round has read: a path that is no node is refused with the nearest, an empty list with the hosts, an unread node with the read that is missing — a read of an asset's raw path is a read of the node, and an ancestor read is a read of the ancestors it returned, not of the node it was called on (ST2 review 1, N7)", async () => {
    const unknown = await create("op-nodes-unknown", [
      `${NODE_HOST}/api/order`,
    ]);
    expect(unknown.isError).toBe(true);
    expect(unknown.data["reason"]).toBe("unknown_node");
    expect(String(unknown.data["detail"])).toContain(`${NODE_HOST}/api/orders`);
    expect(String(unknown.data["detail"])).toContain("Nothing was added.");

    const none = await create("op-nodes-none", []);
    expect(none.data["reason"]).toBe("invalid");
    expect(String(none.data["detail"])).toContain(
      "An intent names at least one node of the surface tree",
    );
    expect(String(none.data["detail"])).toContain(NODE_HOST);

    const unread = await create("op-nodes-made", [ORDERS]);
    expect(unread.data["reason"]).toBe("unread");
    expect(String(unread.data["detail"])).toBe(
      `Read what this node holds first, then send this call again. ${ORDERS}: not read in this round (it holds 2 observations); call read_node_observations(path: "${ORDERS}"). A node counts once every observation on it was returned to you in this round: a read whose since skipped older ones, or a page whose next you did not follow, leaves some unread. read_ancestor_observations reads what is above a path, not the node it names, so it does not count for that node. An intent is planned from what its nodes already hold. Nothing was added.`,
    );

    // A worker's read, and a challenger's, are theirs: neither is this round's.
    expect(
      (await callWorker("read_node_observations", { path: ORDERS })).isError,
    ).toBe(false);
    expect(
      (await callChallenger("read_node_observations", { path: ORDERS }))
        .isError,
    ).toBe(false);
    expect((await create("op-nodes-made", [ORDERS])).data["reason"]).toBe(
      "unread",
    );

    // The asset's own raw path reads the node it hangs on.
    const raw = await callPlanner(
      "read_node_observations",
      { path: `GET ${NODE_HOST}/api/orders/2` },
      token,
    );
    expect(raw.data["path"]).toBe(ORDERS);
    const two = await create("op-nodes-made", [ORDERS, NODE_HOST, CART]);
    expect(two.data["reason"]).toBe("unread");
    expect(String(two.data["detail"])).toContain(
      `Read what these nodes hold first, then send this call again. ${NODE_HOST}: not read in this round (it holds 1 observation); call read_node_observations(path: "${NODE_HOST}"). ${CART}: not read in this round (it holds 1 observation); call read_node_observations(path: "${CART}"). A node counts once`,
    );

    // An ancestor read answers for each ancestor it returned — the host among them — and
    // not for the path it was asked about: it returned nothing that node holds.
    const above = await callPlanner(
      "read_ancestor_observations",
      { path: CART },
      token,
    );
    expect(above.data["nodes_read"]).toContain(NODE_HOST);
    expect(above.data["nodes_read"]).not.toContain(CART);
    const afterAbove = await create("op-nodes-made", [ORDERS, NODE_HOST, CART]);
    expect(afterAbove.isError).toBe(true);
    expect(afterAbove.data["reason"]).toBe("unread");
    expect(String(afterAbove.data["detail"])).toBe(
      `Read what this node holds first, then send this call again. ${CART}: not read in this round (it holds 1 observation); call read_node_observations(path: "${CART}"). A node counts once every observation on it was returned to you in this round: a read whose since skipped older ones, or a page whose next you did not follow, leaves some unread. read_ancestor_observations reads what is above a path, not the node it names, so it does not count for that node. An intent is planned from what its nodes already hold. Nothing was added.`,
    );
    // The node's own read is what it takes.
    await callPlanner("read_node_observations", { path: CART }, token);
    const accepted = await create("op-nodes-made", [ORDERS, NODE_HOST, CART]);
    expect(accepted.isError ? accepted.text : "accepted").toBe("accepted");
    expect(accepted.data["nodes"]).toEqual([ORDERS, NODE_HOST, CART]);

    const intentId = String(accepted.data["intent_id"]);
    const listed = await callPlanner("list_intents", {}, token);
    expect(
      (listed.data["intents"] as Array<Record<string, unknown>>).find(
        (each) => each["intent_id"] === intentId,
      )?.["nodes"],
    ).toEqual([ORDERS, NODE_HOST, CART]);
    const read = await callPlanner(
      "read_intent",
      { intent_id: intentId },
      token,
    );
    expect(read.data["nodes"]).toEqual([ORDERS, NODE_HOST, CART]);
    expect(String(read.data["record"])).toContain(
      `Nodes of the surface tree it is about: ${ORDERS}; ${NODE_HOST}; ${CART}`,
    );

    // The exact retry replays; the same operation with other nodes is another request.
    const replayed = await create("op-nodes-made", [ORDERS, NODE_HOST, CART]);
    expect(replayed.data["intent_id"]).toBe(intentId);
    const changed = await create("op-nodes-made", [ORDERS]);
    expect(changed.isError).toBe(true);
    expect(changed.data["reason"]).toBe("conflict");
  });

  test("an exact retry of a call that made its intent is replayed and not held to the node check again, though the path it named is no longer the node that was read; the same operation with other input is a conflict (ST2 review 1, N2)", async () => {
    const GET_ORDER = `POST ${NODE_HOST}/acme.v1.Orders/Get`;
    const record = (operationId: string, grpc: boolean) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const store = yield* ObservationStore;
          yield* store.recordAsset(WORKER, {
            operationId,
            kind: "endpoint",
            url: `${BASE}/acme.v1.Orders/Get`,
            method: "POST",
            note: "found in the client bundle",
            ...(grpc
              ? { operation: { protocol: "grpc", key: "/acme.v1.Orders/Get" } }
              : {}),
          });
        }).pipe(Effect.orDie),
      );
    await record("op-nodes-retry-rest", false);
    await callPlanner("read_node_observations", { path: GET_ORDER }, token);
    const first = await create("op-nodes-retry", [GET_ORDER]);
    expect(first.isError ? first.text : "accepted").toBe("accepted");

    // The endpoint turns out to be a gRPC method: its REST nodes go, and the intent with
    // them. The path the call named is now another node, which this round has not read.
    await record("op-nodes-retry-grpc", true);
    const fresh = await create("op-nodes-retry-new", [GET_ORDER]);
    expect(fresh.isError).toBe(true);
    expect(["unread", "unknown_node"]).toContain(String(fresh.data["reason"]));

    // The exact retry is the write that already happened: the original answer, replayed.
    const retried = await create("op-nodes-retry", [GET_ORDER]);
    expect(retried.isError ? retried.text : "replayed").toBe("replayed");
    expect(retried.data["intent_id"]).toBe(first.data["intent_id"]);
    expect(retried.data["replayed"]).toBe(true);
    // With other input it is the store's conflict, not a node refusal.
    const changed = await create("op-nodes-retry", [`${NODE_HOST}/nowhere`]);
    expect(changed.isError).toBe(true);
    expect(changed.data["reason"]).toBe("conflict");
  });

  test("a node read answers what the goal recorded on that node, oldest first, one line each, with its counts and a cursor; the cursor returns only what is newer; another goal's observation on the node is not this goal's", async () => {
    const whole = await callPlanner(
      "read_node_observations",
      { path: ORDERS },
      token,
    );
    expect(whole.isError ? whole.text : "read").toBe("read");
    expect(whole.data["goal_id"]).toBe(GOAL_NODES);
    expect(whole.data["path"]).toBe(ORDERS);
    expect(whole.data["nodes_read"]).toEqual([ORDERS]);
    expect(idsOf(whole)).toEqual([made.first, made.second]);
    expect(idsOf(whole)).not.toContain(made.other);
    expect([
      whole.data["total"],
      whole.data["new_since_cursor"],
      whole.data["returned"],
    ]).toEqual([2, 2, 2]);
    const lines = whole.data["observations"] as Array<Record<string, unknown>>;
    expect(whole.data["cursor"]).toBe(lines[1]?.["sequence"]);
    for (const each of lines) {
      // One node is read, and the answer names it once, as path (Follow-ups G, D2).
      expect("node" in each).toBe(false);
      expect(whole.data["path"]).toBe(ORDERS);
      // The briefing's own index line: the id, the outcome, the worker's result line.
      expect(String(each["line"])).toContain(String(each["observation_id"]));
      expect(String(each["line"])).toContain("positive");
      expect(String(each["line"])).toContain(multiCaseInput().resultLine);
      expect(String(each["line"])).not.toContain("\n");
    }
    expect(whole.data["below"]).toEqual([]);

    const firstCursor = Number(lines[0]?.["sequence"]);
    const newer = await callPlanner(
      "read_node_observations",
      { path: ORDERS, since: firstCursor },
      token,
    );
    expect(idsOf(newer)).toEqual([made.second]);
    expect([
      newer.data["total"],
      newer.data["new_since_cursor"],
      newer.data["returned"],
      newer.data["cursor"],
    ]).toEqual([2, 1, 1, whole.data["cursor"]]);

    // Nothing newer: nothing returned, and the cursor is the one that was passed.
    const nothing = await callPlanner(
      "read_node_observations",
      { path: ORDERS, since: whole.data["cursor"] },
      token,
    );
    expect([
      nothing.data["total"],
      nothing.data["new_since_cursor"],
      nothing.data["returned"],
      nothing.data["cursor"],
    ]).toEqual([2, 0, 0, whole.data["cursor"]]);

    // What is under a node is named, not returned.
    const api = await callPlanner(
      "read_node_observations",
      { path: `${NODE_HOST}/api` },
      token,
    );
    expect(idsOf(api)).toEqual([]);
    expect(api.data["cursor"]).toBe(0);
    expect(api.data["below"]).toEqual([
      { path: `${NODE_HOST}/api/cart`, observations: 1 },
      { path: `${NODE_HOST}/api/orders`, observations: 2 },
    ]);
  });

  test.each([
    ["absent", {}],
    ["null", { since: null }],
    ['the word "null"', { since: "null" }],
    ["an empty string", { since: "" }],
    ["zero", { since: 0 }],
  ] as const)("since %s reads the whole node", async (_label, extra) => {
    const read = await callPlanner(
      "read_node_observations",
      { path: ORDERS, ...extra },
      token,
    );
    expect(idsOf(read)).toEqual([made.first, made.second]);
  });

  test("since and depth take a number as digits in a string, and anything else is refused in a sentence that says what to send", async () => {
    const whole = await callPlanner(
      "read_node_observations",
      { path: ORDERS },
      token,
    );
    const first = Number(
      (whole.data["observations"] as Array<Record<string, unknown>>)[0]?.[
        "sequence"
      ],
    );
    const digits = await callPlanner(
      "read_node_observations",
      { path: ORDERS, since: String(first) },
      token,
    );
    expect(idsOf(digits)).toEqual([made.second]);
    const word = await callPlanner(
      "read_node_observations",
      { path: ORDERS, since: "yesterday" },
      token,
    );
    expect(word.isError).toBe(true);
    expect(word.data["reason"]).toBe("invalid");
    expect(String(word.data["detail"])).toBe(
      'since is a whole number, 0 or more, and "yesterday" is not one. Leave since out to read everything, not only what is new. Nothing was read.',
    );
    const depth = await callPlanner(
      "read_ancestor_observations",
      { path: ORDERS, depth: 0 },
      token,
    );
    expect(depth.data["reason"]).toBe("invalid");
    // What leaving it out does is said in the tool's own words: "none" of a depth read as
    // no levels where it means no limit (ST2 review 2, N2).
    expect(String(depth.data["detail"])).toBe(
      "depth is a whole number, 1 or more, and 0 is not one. Leave depth out to read every ancestor up to the host. Nothing was read.",
    );
    const one = await callPlanner(
      "read_ancestor_observations",
      { path: ORDERS, depth: "1" },
      token,
    );
    expect(one.data["nodes_read"]).toEqual([`${NODE_HOST}/api/orders/{id}`]);

    // What is no number at all is answered by the tool too, in the same sentence, and not
    // by the decoder (ST2 review 1, N3): a fraction, a boolean, a list, an object.
    for (const [value, printed] of [
      [1.5, "1.5"],
      [true, "true"],
      [[1], "[1]"],
      [{ after: 1 }, '{"after":1}'],
    ] as const) {
      const odd = await callPlanner(
        "read_node_observations",
        { path: ORDERS, since: value },
        token,
      );
      expect(odd.isError).toBe(true);
      expect(odd.data["reason"]).toBe("invalid");
      expect(String(odd.data["detail"])).toBe(
        `since is a whole number, 0 or more, and ${printed} is not one. Leave since out to read everything, not only what is new. Nothing was read.`,
      );
      const far = await callPlanner(
        "read_ancestor_observations",
        { path: ORDERS, depth: value },
        token,
      );
      expect(far.data["reason"]).toBe("invalid");
      expect(String(far.data["detail"])).toBe(
        `depth is a whole number, 1 or more, and ${printed} is not one. Leave depth out to read every ancestor up to the host. Nothing was read.`,
      );
      const tree = await callPlanner(
        "read_surface",
        { path: NODE_HOST, depth: value },
        token,
      );
      expect(tree.data["reason"]).toBe("invalid");
      expect(String(tree.data["detail"])).toBe(
        `depth is a whole number, 0 or more, and ${printed} is not one. Leave depth out to list everything below the starting node. Nothing was read.`,
      );
    }
    // read_node_observations has no depth: one that is sent is not read, the answer is the
    // node's, and the tool says so where an agent reads what it takes.
    const noDepth = await callPlanner(
      "read_node_observations",
      { path: ORDERS, depth: 2 },
      token,
    );
    expect(noDepth.isError ? noDepth.text : "read").toBe("read");
    expect(noDepth.data["nodes_read"]).toEqual([ORDERS]);
  });

  test("an ancestor read answers what is recorded on the ancestors themselves, nearest first, to the host or as far as depth says; a host has none", async () => {
    const above = await callPlanner(
      "read_ancestor_observations",
      { path: ORDERS },
      token,
    );
    expect(above.data["path"]).toBe(ORDERS);
    expect(above.data["nodes_read"]).toEqual([
      `${NODE_HOST}/api/orders/{id}`,
      `${NODE_HOST}/api/orders`,
      `${NODE_HOST}/api`,
      NODE_HOST,
    ]);
    // Only the host has anything on it; the cart is a sibling branch's.
    expect(idsOf(above)).toEqual([made.host]);
    expect(
      (above.data["observations"] as Array<Record<string, unknown>>)[0]?.[
        "node"
      ],
    ).toBe(NODE_HOST);
    expect([
      above.data["total"],
      above.data["new_since_cursor"],
      above.data["returned"],
    ]).toEqual([1, 1, 1]);
    expect("below" in above.data).toBe(false);

    const parent = await callPlanner(
      "read_ancestor_observations",
      { path: ORDERS, depth: 1, since: null },
      token,
    );
    expect(parent.data["nodes_read"]).toEqual([`${NODE_HOST}/api/orders/{id}`]);
    expect([parent.data["total"], parent.data["cursor"]]).toEqual([0, 0]);

    const host = await callPlanner(
      "read_ancestor_observations",
      { path: NODE_HOST },
      token,
    );
    expect(host.data["nodes_read"]).toEqual([]);
    expect(idsOf(host)).toEqual([]);
  });

  test("a path that names no node is refused with the nearest paths that exist, and nothing is read", async () => {
    const unknown = await callPlanner(
      "read_node_observations",
      { path: `${NODE_HOST}/api/order` },
      token,
    );
    expect(unknown.isError).toBe(true);
    expect(unknown.data["_tag"]).toBe("SurfaceReadRefused");
    expect(unknown.data["reason"]).toBe("unknown_path");
    expect(unknown.data["nearest"]).toContain(`${NODE_HOST}/api/orders`);
    expect(String(unknown.data["detail"])).toContain("Nothing was read.");
  });

  test("a worker reads the same node under its intent's goal, by cursor too, and one observation in full — its own goal's, not another's", async () => {
    const node = await callWorker("read_node_observations", { path: ORDERS });
    expect(node.isError ? node.text : "read").toBe("read");
    expect(node.data["goal_id"]).toBe(GOAL_NODES);
    expect(idsOf(node)).toEqual([made.first, made.second]);
    const later = await callWorker("read_node_observations", {
      path: ORDERS,
      since: node.data["cursor"],
    });
    expect([later.data["new_since_cursor"], later.data["returned"]]).toEqual([
      0, 0,
    ]);
    const above = await callWorker("read_ancestor_observations", {
      path: ORDERS,
    });
    expect(idsOf(above)).toEqual([made.host]);

    const full = await callWorker("read_observation", {
      observation_id: made.first,
    });
    expect(full.isError ? full.text : "read").toBe("read");
    expect(String(full.data["record"])).toContain(made.first);
    const theirs = await callWorker("read_observation", {
      observation_id: made.other,
    });
    expect(theirs.isError).toBe(true);
  });

  test("a challenger reads a node under its own goal, which has recorded nothing there", async () => {
    const node = await callChallenger("read_node_observations", {
      path: ORDERS,
    });
    expect(node.isError ? node.text : "read").toBe("read");
    expect(node.data["goal_id"]).toBe(GOAL_CHAIN);
    expect([node.data["total"], node.data["returned"]]).toEqual([0, 0]);
    const above = await callChallenger("read_ancestor_observations", {
      path: ORDERS,
      depth: null,
    });
    expect((above.data["nodes_read"] as unknown[]).length).toBe(4);
  });

  test("a round and a challenger stage read the tree itself with read_surface, under their own goal, and a worker has no such tool (ST2 review 1, L1)", async () => {
    const under = await callPlanner(
      "read_surface",
      { path: `${NODE_HOST}/api`, depth: 1 },
      token,
    );
    expect(under.isError ? under.text : "read").toBe("read");
    expect(under.data["goal_id"]).toBe(GOAL_NODES);
    const lines = under.data["structure"] as string[];
    expect(lines[0]?.startsWith(`${NODE_HOST}/api · `)).toBe(true);
    expect(lines.some((line) => line.startsWith(`${NODE_HOST}/api/cart`))).toBe(
      true,
    );
    expect(under.data["nodes"]).toBe(lines.length);

    const whole = await callChallenger("read_surface", {});
    expect(whole.isError ? whole.text : "read").toBe("read");
    expect(whole.data["goal_id"]).toBe(GOAL_CHAIN);
    expect(
      (whole.data["structure"] as string[]).some((line) =>
        line.startsWith(`${NODE_HOST} · `),
      ),
    ).toBe(true);

    // A worker's intent names its nodes; the tree is not its to walk.
    const worker = await rpc(
      workerUrl,
      "tools/call",
      { name: "read_surface", arguments: {} },
      nodesWorkerToken,
    );
    expect(worker.body?.["result"]).toBeUndefined();
    expect(worker.body?.["error"]).toBeDefined();
  });

  test("the reads advertise since and depth as optional, null named once, and the main agent's two say what an intent needs", async () => {
    type Listed = {
      name: string;
      description?: string;
      inputSchema?: {
        required?: string[];
        properties: Record<string, { anyOf?: unknown[] }>;
      };
    };
    const toolsOf = async (url: string, bearer: string) =>
      (
        (await rpc(url, "tools/list", {}, bearer)).body?.["result"] as
          { tools?: Listed[] } | undefined
      )?.tools ?? [];
    for (const [url, bearer, planner] of [
      [plannerUrl, token, true],
      [workerUrl, nodesWorkerToken, false],
      [challengerUrl, challengerToken, false],
    ] as const) {
      const tools = await toolsOf(url, bearer);
      const node = tools.find((each) => each.name === "read_node_observations");
      const above = tools.find(
        (each) => each.name === "read_ancestor_observations",
      );
      expect(node?.inputSchema?.required ?? []).toEqual(["path"]);
      expect(above?.inputSchema?.required ?? []).toEqual(["path"]);
      for (const [tool, field] of [
        [node, "since"],
        [above, "since"],
        [above, "depth"],
      ] as const)
        expect(
          (tool?.inputSchema?.properties[field]?.anyOf ?? []).filter(
            (branch) => JSON.stringify(branch) === '{"type":"null"}',
          ).length,
        ).toBe(1);
      for (const tool of [node, above])
        expect(
          (tool?.description ?? "").includes(
            "An intent can name a node only after read_node_observations returned EVERY observation that node holds to you in this round: a read without since, following next until it is null. A since that skipped older ones, or a page whose next you did not follow, leaves the node unread. read_ancestor_observations counts for the ancestors it returned (nodes_read), not for the node whose path you passed.",
          ),
        ).toBe(planner);
      // What a cursor does not show (ST2 review 1, L3), on both reads and on since itself.
      expect(node?.description ?? "").toContain(
        "A read with since shows NEW observations and nothing else.",
      );
      expect(node?.description ?? "").toContain(
        "For those, read without since",
      );
      expect(above?.description ?? "").toContain(
        "a read with\nsince shows new observations only: a dismissal, a superseded mark, or what an\noperator's merge brought onto an ancestor, needs a read without since.",
      );
      for (const tool of [node, above])
        expect(
          JSON.stringify(tool?.inputSchema?.properties["since"]),
        ).toContain(
          "does not show a dismissal, a superseded mark or what an operator's merge brought onto the node",
        );
      // depth is the ancestor read's, and the node read says it has none (N3).
      expect(node?.inputSchema?.properties["depth"]).toBeUndefined();
      expect(node?.description ?? "").toContain(
        "It has no depth, and one that is sent is not read",
      );
    }
  });

  test("a read in the previous round does not count in the next one", async () => {
    const nextToken = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const credentials = yield* McpCredentials;
        yield* store.settleRound(ROUND_NODES, "settled", {
          _tag: "supervisor",
        });
        const next = yield* store.openRound(HOST, {
          goalId: GOAL_NODES,
          roundId: ROUND_NODES_NEXT,
          budget: 2,
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          harnessSessionId: "ses_nodes_next",
        });
        const issued = yield* credentials
          .issue({
            _tag: "round",
            targetId: TARGET,
            goalId: GOAL_NODES,
            roundId: ROUND_NODES_NEXT,
            roundFence: next.writeFence,
          })
          .pipe(Scope.provide(grantScope));
        return Redacted.value(issued.token);
      }).pipe(Effect.orDie),
    );
    const refusedNext = await create("op-nodes-next", [ORDERS], nextToken);
    expect(refusedNext.data["reason"]).toBe("unread");
    await callPlanner("read_node_observations", { path: ORDERS }, nextToken);
    const accepted = await create("op-nodes-next", [ORDERS], nextToken);
    expect(accepted.isError ? accepted.text : "accepted").toBe("accepted");
  });

  // Last: it puts 205 observations on a node of its own, which the counts above do not hold.
  test("a read returns at most 100 lines, the oldest of the new ones, and its cursor pages through the rest: 100, 100, 5, none, with total the same throughout (ST2 review 1, L2)", async () => {
    const REPORTS = `GET ${NODE_HOST}/api/reports`;
    const count = NODE_READ_MAX * 2 + 5;
    const ids = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const recorded: string[] = [];
        for (let index = 0; index < count; index += 1)
          recorded.push(
            (yield* store.recordObservation(
              WORKER,
              multiCaseInput({
                operationId: `op-nodes-many-${String(index)}`,
                assets: [
                  {
                    url: `${BASE}/api/reports`,
                    method: "GET",
                    relation: "tested" as const,
                  },
                ],
              }),
            )).observationId,
          );
        return recorded;
      }).pipe(Effect.orDie),
    );
    const countsOf = (outcome: ToolOutcome) => [
      outcome.data["total"],
      outcome.data["new_since_cursor"],
      outcome.data["returned"],
    ];
    const first = await callWorker("read_node_observations", { path: REPORTS });
    expect(first.isError ? first.text : "read").toBe("read");
    expect(countsOf(first)).toEqual([count, count, NODE_READ_MAX]);
    expect(idsOf(first)).toEqual(ids.slice(0, NODE_READ_MAX));
    const lines = first.data["observations"] as Array<Record<string, unknown>>;
    expect(first.data["cursor"]).toBe(lines.at(-1)?.["sequence"]);
    // A cut read says so plainly: how many more, that they are newer, the exact call (ST5 F3).
    expect(first.data["next"]).toBe(
      `${String(count - NODE_READ_MAX)} more observations are not in this answer, all newer than the ones here (this read lists the oldest first): call read_node_observations(path: "${REPORTS}", since: ${String(first.data["cursor"])}) for the next page.`,
    );

    const second = await callWorker("read_node_observations", {
      path: REPORTS,
      since: first.data["cursor"],
    });
    expect(countsOf(second)).toEqual([
      count,
      count - NODE_READ_MAX,
      NODE_READ_MAX,
    ]);
    expect(idsOf(second)).toEqual(ids.slice(NODE_READ_MAX, NODE_READ_MAX * 2));

    const third = await callWorker("read_node_observations", {
      path: REPORTS,
      since: second.data["cursor"],
    });
    expect(countsOf(third)).toEqual([count, 5, 5]);
    expect(idsOf(third)).toEqual(ids.slice(NODE_READ_MAX * 2));
    expect(second.data["next"]).toContain(
      "5 more observations are not in this answer",
    );
    expect(third.data["next"]).toBeNull();

    const fourth = await callWorker("read_node_observations", {
      path: REPORTS,
      since: third.data["cursor"],
    });
    expect(countsOf(fourth)).toEqual([count, 0, 0]);
    expect(fourth.data["cursor"]).toBe(third.data["cursor"]);

    // The ancestor read is the same read: what is on the operation's parent is none, and
    // the operation's own 205 are not its ancestors'.
    const above = await callWorker("read_ancestor_observations", {
      path: REPORTS,
      depth: 1,
    });
    expect(countsOf(above)).toEqual([0, 0, 0]);
    expect(above.data["next"]).toBeNull();
  });

  test("a paging argument sent under a name the read does not take is refused naming the one it takes, and nothing is read (Follow-ups D, RV-N1)", async () => {
    const cases = [
      [
        "read_node_observations",
        { path: ORDERS, cursor: 3 },
        "cursor",
        "since",
        true,
      ],
      [
        "read_ancestor_observations",
        { path: ORDERS, next_after: "3" },
        "next_after",
        "since",
        false,
      ],
      [
        "read_node_observations",
        { path: ORDERS, after: 3 },
        "after",
        "since",
        false,
      ],
      ["list_intents", { cursor: "int_x" }, "cursor", "after", true],
      [
        "list_observations",
        { next_after: "obs_x" },
        "next_after",
        "after",
        false,
      ],
      ["list_open_questions", { since: 4 }, "since", "after", false],
      [
        "read_surface",
        { path: NODE_HOST, depth: 1, next_after: "x" },
        "next_after",
        "after",
        true,
      ],
      ["read_surface", { cursor: "x" }, "cursor", "after", false],
    ] as const;
    for (const [tool, args, sent, takes, answered] of cases) {
      const refusal = await callPlanner(tool, { ...args }, token);
      expect([tool, sent, refusal.isError]).toEqual([tool, sent, true]);
      expect(refusal.data["reason"]).toBe("invalid");
      expect(String(refusal.data["detail"])).toBe(
        `${tool} takes no ${sent} argument: it takes ${takes}. ${
          answered
            ? `The ${sent} its answer gives goes back as ${takes}: send the same call with ${takes} in place of ${sent}.`
            : `Send the same call with ${takes} in place of ${sent}.`
        } Nothing was read.`,
      );
    }
    // The names the reads take are not touched.
    expect(
      (
        await callPlanner(
          "read_node_observations",
          { path: ORDERS, since: 0 },
          token,
        )
      ).isError,
    ).toBe(false);
    expect(
      (await callPlanner("list_intents", { after: null }, token)).isError,
    ).toBe(false);
  });

  // After the paging test: it puts observations on nodes of its own and opens a round.
  test("a node counts as read only when every observation on it was returned this round: a since taken from another node and a cut read not followed leave it unread, the refusal names the node, how many are unread and the exact read; a followed chain and a node with none count (Follow-ups D, RV-M1)", async () => {
    const REFUND = `POST ${NODE_HOST}/api/refund`;
    const LINES = `GET ${NODE_HOST}/api/lines`;
    const LEDGER = `GET ${NODE_HOST}/api/ledger`;
    const EMPTY = `${NODE_HOST}/api/ledger`;
    const ROUND_GATE = "rnd-nodes-gate";
    const { gateToken, refunds } = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const credentials = yield* McpCredentials;
        let index = 0;
        const observe = (path: string, method: string) =>
          Effect.map(
            store.recordObservation(
              WORKER,
              multiCaseInput({
                operationId: `op-nodes-gate-${String((index += 1))}`,
                assets: [
                  {
                    url: `${BASE}${path}`,
                    method,
                    relation: "tested" as const,
                  },
                ],
              }),
            ),
            (recorded) => recorded.observationId,
          );
        const refunds: string[] = [];
        // Two on the refund before the lines' one, three after: the lines' cursor skips two.
        refunds.push(yield* observe("/api/refund", "POST"));
        refunds.push(yield* observe("/api/refund", "POST"));
        yield* observe("/api/lines", "GET");
        for (let each = 0; each < 3; each += 1)
          refunds.push(yield* observe("/api/refund", "POST"));
        // A node of 105: one read returns 100.
        for (let each = 0; each < NODE_READ_MAX + 5; each += 1)
          yield* observe("/api/ledger", "GET");
        yield* store.settleRound(ROUND_NODES_NEXT, "settled", {
          _tag: "supervisor",
        });
        const round = yield* store.openRound(HOST, {
          goalId: GOAL_NODES,
          roundId: ROUND_GATE,
          budget: 10,
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          harnessSessionId: "ses_nodes_gate",
        });
        const issued = yield* credentials
          .issue({
            _tag: "round",
            targetId: TARGET,
            goalId: GOAL_NODES,
            roundId: ROUND_GATE,
            roundFence: round.writeFence,
          })
          .pipe(Scope.provide(grantScope));
        return { gateToken: Redacted.value(issued.token), refunds };
      }).pipe(Effect.orDie),
    );
    const read = (args: Record<string, unknown>) =>
      callPlanner("read_node_observations", args, gateToken);
    const TAIL =
      "A node counts once every observation on it was returned to you in this round: a read whose since skipped older ones, or a page whose next you did not follow, leaves some unread. read_ancestor_observations reads what is above a path, not the node it names, so it does not count for that node. An intent is planned from what its nodes already hold. Nothing was added.";

    // Never read: the node, how many it holds, the read.
    const never = await create("op-gate-refund", [REFUND], gateToken);
    expect(never.data["reason"]).toBe("unread");
    expect(String(never.data["detail"])).toBe(
      `Read what this node holds first, then send this call again. ${REFUND}: not read in this round (it holds 5 observations); call read_node_observations(path: "${REFUND}"). ${TAIL}`,
    );

    // The live case: since set to another node's cursor skips the refund's two oldest.
    const lines = await read({ path: LINES });
    const skipped = await read({ path: REFUND, since: lines.data["cursor"] });
    expect(idsOf(skipped)).toEqual(refunds.slice(2));
    const partly = await create("op-gate-refund", [REFUND], gateToken);
    expect(partly.data["reason"]).toBe("unread");
    expect(String(partly.data["detail"])).toBe(
      `Read what this node holds first, then send this call again. ${REFUND}: 2 of its 5 observations are unread; call read_node_observations(path: "${REFUND}"). ${TAIL}`,
    );
    // The read it names is enough: it returned the two.
    const whole = await read({ path: REFUND });
    const refund = await create("op-gate-refund", [REFUND], gateToken);
    expect(refund.isError ? refund.text : "accepted").toBe("accepted");

    // A cut read whose next is not followed: five unread, and the read is the next page.
    const first = await read({ path: LEDGER });
    expect(first.data["next"]).not.toBeNull();
    const cut = await create("op-gate-ledger", [LEDGER], gateToken);
    expect(cut.data["reason"]).toBe("unread");
    expect(String(cut.data["detail"])).toBe(
      `Read what this node holds first, then send this call again. ${LEDGER}: 5 of its 105 observations are unread; call read_node_observations(path: "${LEDGER}", since: ${String(first.data["cursor"])}). ${TAIL}`,
    );
    // Followed, the chain of two pages covers the node.
    const second = await read({ path: LEDGER, since: first.data["cursor"] });
    expect(second.data["next"]).toBeNull();
    const ledger = await create("op-gate-ledger", [LEDGER], gateToken);
    expect(ledger.isError ? ledger.text : "accepted").toBe("accepted");

    // A node with no observation of its own: one read counts it, and none is not enough.
    const empty = await create("op-gate-empty", [EMPTY], gateToken);
    expect(empty.isError).toBe(true);
    expect(String(empty.data["detail"])).toContain(
      `${EMPTY}: not read in this round (it holds 0 observations); call read_node_observations(path: "${EMPTY}").`,
    );
    const emptyRead = await read({ path: EMPTY });
    expect(emptyRead.data["total"]).toBe(0);
    const accepted = await create("op-gate-empty", [EMPTY], gateToken);
    expect(accepted.isError ? accepted.text : "accepted").toBe("accepted");

    // An observation recorded on a read node since makes it unread again, by one.
    const later = await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        return (yield* store.recordObservation(
          WORKER,
          multiCaseInput({
            operationId: "op-nodes-gate-later",
            assets: [
              {
                url: `${BASE}/api/refund`,
                method: "POST",
                relation: "tested" as const,
              },
            ],
          }),
        )).observationId;
      }).pipe(Effect.orDie),
    );
    const stale = await create("op-gate-refund-again", [REFUND], gateToken);
    expect(String(stale.data["detail"])).toContain(
      `${REFUND}: 1 of its 6 observations is unread; call read_node_observations(path: "${REFUND}", since: ${String(whole.data["cursor"])}).`,
    );
    const caughtUp = await read({ path: REFUND, since: whole.data["cursor"] });
    expect(idsOf(caughtUp)).toEqual([later]);
    const again = await create("op-gate-refund-again", [REFUND], gateToken);
    expect(again.isError ? again.text : "accepted").toBe("accepted");
  });

  test("a cut ancestor read's next names the same read: the path, the depth only when one was sent, and since set to the cursor (Follow-ups D, RV-N3)", async () => {
    const VAULT = `${NODE_HOST}/api/vault`;
    const ITEM = `GET ${NODE_HOST}/api/vault/item`;
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        // On the host (an asset with no method lands there), and one on an operation under it.
        for (let index = 0; index < NODE_READ_MAX + 3; index += 1)
          yield* store.recordObservation(
            WORKER,
            multiCaseInput({
              operationId: `op-nodes-vault-${String(index)}`,
              assets: [
                { url: `${BASE}/api/vault`, relation: "tested" as const },
              ],
            }),
          );
        yield* store.recordObservation(
          WORKER,
          multiCaseInput({
            operationId: "op-nodes-vault-item",
            assets: [
              {
                url: `${BASE}/api/vault/item`,
                method: "GET",
                relation: "tested" as const,
              },
            ],
          }),
        );
      }).pipe(Effect.orDie),
    );
    const withDepth = await callWorker("read_ancestor_observations", {
      path: ITEM,
      depth: 4,
    });
    // Nearest first, the fourth is the host.
    expect(withDepth.data["nodes_read"]).toEqual([
      `${VAULT}/item`,
      VAULT,
      `${NODE_HOST}/api`,
      NODE_HOST,
    ]);
    expect(withDepth.data["returned"]).toBe(NODE_READ_MAX);
    const more = Number(withDepth.data["new_since_cursor"]) - NODE_READ_MAX;
    expect(withDepth.data["next"]).toBe(
      `${String(more)} more observations are not in this answer, all newer than the ones here (this read lists the oldest first): call read_ancestor_observations(path: "${ITEM}", depth: 4, since: ${String(withDepth.data["cursor"])}) for the next page.`,
    );
    const rest = await callWorker("read_ancestor_observations", {
      path: ITEM,
      depth: 4,
      since: withDepth.data["cursor"],
    });
    expect([rest.data["returned"], rest.data["next"]]).toEqual([more, null]);
    // Without a depth the call it names has none either.
    const whole = await callWorker("read_ancestor_observations", {
      path: ITEM,
    });
    expect(whole.data["next"]).toBe(
      `${String(more)} more observations are not in this answer, all newer than the ones here (this read lists the oldest first): call read_ancestor_observations(path: "${ITEM}", since: ${String(whole.data["cursor"])}) for the next page.`,
    );
  });

  test("read_surface never lists a level in part: the 80 nodes under a host that do not fit are one line that counts them and names the call that lists them, the hosts after it keep their lines, every node is listed or counted, and the answer goes out once (ST2 review 2, F2; surface tree ST3a, ruling 6)", async () => {
    // A host that sorts before the suite's own, with 240 nodes this goal has nothing on:
    // 80 resources, a namespace under each and its operation.
    const WIDE = "aaa-wide.test:80";
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        for (let index = 0; index < 80; index += 1)
          yield* store.recordAsset(WORKER, {
            operationId: `op-nodes-wide-${String(index)}`,
            kind: "endpoint",
            url: `http://aaa-wide.test/r${String(index).padStart(2, "0")}/x`,
            method: "GET",
            note: "mapped by a crawl",
          });
      }).pipe(Effect.orDie),
    );
    const sent = await rpc(
      plannerUrl,
      "tools/call",
      { name: "read_surface", arguments: {} },
      token,
    );
    const result = sent.body?.["result"] as Record<string, unknown> & {
      readonly content: readonly {
        readonly type: string;
        readonly text: string;
      }[];
    };
    // Once: its JSON in one text block, and no structured copy beside it (ST3c, item 11).
    expect(result.content).toHaveLength(1);
    expect(result.content[0]?.type).toBe("text");
    expect("structuredContent" in result).toBe(false);
    const whole = outcomeOf(sent.body);
    expect(whole.data).toEqual(JSON.parse(result.content[0]?.text ?? ""));
    expect(whole.data["path"]).toBeNull();
    // Not a page: the fields of one are not in the answer.
    expect(Object.keys(whole.data)).not.toContain("level_total");
    expect(Object.keys(whole.data)).not.toContain("next_after");

    const lines = whole.data["structure"] as string[];
    const leftOut = Number(whole.data["left_out"]);
    // The wide host's level is 80 nodes and a line under each: it does not fit, and it is
    // one line. None of the 80 is listed, not the first of them either.
    const wideAt = lines.indexOf(`${WIDE} · no observations`);
    expect(lines.slice(wideAt, wideAt + 2)).toEqual([
      `${WIDE} · no observations`,
      `… 80 nodes under ${WIDE}, no observations below: read_surface(${WIDE}, depth 1) lists them`,
    ]);
    expect(lines.filter((line) => line.startsWith(`${WIDE}/`))).toEqual([]);
    expect(leftOut).toBe(80 * 3);
    expect(lines.length).toBeLessThanOrEqual(STRUCTURE_MAX_LINES);
    expect(lines.join("\n")).not.toContain("left out");
    // After the collapsed level, and listed: the suite's host, the operation this goal
    // recorded on, and the one that holds 205.
    const pathsListed = lines.map((line) => line.split(" · ")[0]);
    expect(pathsListed).toContain(NODE_HOST);
    expect(pathsListed).toContain(ORDERS);
    expect(pathsListed).toContain(`GET ${NODE_HOST}/api/reports`);
    expect(lines.find((line) => line.startsWith(`${ORDERS} · `))).toContain(
      "observation",
    );

    // Every node is in the listing or in the count: host by host, the target's nodes add
    // up to what the whole listing printed and what it left out.
    const hosts = await callPlanner("read_surface", { depth: 0 }, token);
    expect(hosts.data["left_out"]).toBe(0);
    const hostPaths = (hosts.data["structure"] as string[]).map(
      (line) => line.split(" · ")[0] ?? "",
    );
    expect(hostPaths).toContain(WIDE);
    expect(hostPaths).toContain(NODE_HOST);
    // The wide host comes before the suite's own in tree order.
    expect(hostPaths.indexOf(WIDE)).toBeLessThan(hostPaths.indexOf(NODE_HOST));
    for (const host of hostPaths) expect(pathsListed).toContain(host);
    let total = 0;
    for (const host of hostPaths) {
      const under = await callPlanner("read_surface", { path: host }, token);
      const size = Number(under.data["nodes"]) + Number(under.data["left_out"]);
      if (host === WIDE) expect(size).toBe(1 + 80 * 3);
      total += size;
    }
    expect(Number(whole.data["nodes"]) + leftOut).toBe(total);

    // The call the line names: one level under the wide host, whole, in one page.
    const level = await callPlanner(
      "read_surface",
      { path: WIDE, depth: 1 },
      token,
    );
    expect(level.data["left_out"]).toBe(0);
    expect(level.data["nodes"]).toBe(81);
    expect(level.data["level_total"]).toBe(80);
    expect(level.data["returned"]).toBe(80);
    expect(level.data["next_after"]).toBeNull();
    expect(level.data["structure"]).toHaveLength(81);
  });

  test("read_surface(path, depth 1, after) pages one level: 320 fields of a GraphQL type are three answers in tree order, each naming the next, and the node read from a later page is there; after with any other call is refused in the tool's own sentence and reads nothing (surface tree ST3a, ruling 5)", async () => {
    const MUTATION = `POST ${NODE_HOST}/graphql graphql:Mutation`;
    const field = (index: number) => `field${String(index).padStart(3, "0")}`;
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        for (let index = 0; index < 320; index += 1)
          yield* store.recordAsset(WORKER, {
            operationId: `op-nodes-field-${String(index)}`,
            kind: "endpoint",
            url: `${BASE}/graphql`,
            method: "POST",
            note: "from the schema",
            operation: { protocol: "graphql", key: `Mutation.${field(index)}` },
          });
        // One observation far down the level: plain tree order does not bring it forward.
        yield* store.recordObservation(
          WORKER,
          multiCaseInput({
            operationId: "op-nodes-field-observed",
            assets: [
              {
                url: `${BASE}/graphql`,
                method: "POST",
                relation: "tested" as const,
                operation: {
                  protocol: "graphql",
                  key: `Mutation.${field(300)}`,
                },
              },
            ],
          }),
        );
      }).pipe(Effect.orDie),
    );
    // The rule is in the tool's own description, and after is an argument it offers.
    const offered = (
      (await rpc(plannerUrl, "tools/list", {}, token)).body?.["result"] as
        | {
            readonly tools?: ReadonlyArray<{
              readonly name: string;
              readonly description: string;
              readonly inputSchema: { readonly properties: object };
            }>;
          }
        | undefined
    )?.tools?.find((tool) => tool.name === "read_surface");
    expect(Object.keys(offered?.inputSchema.properties ?? {})).toEqual([
      "path",
      "depth",
      "after",
    ]);
    for (const said of [
      "never shows part of a level: a level is listed whole, or it is\none line under its parent",
      "read_surface(path, depth 1) lists ONE level",
      "While next_after is\nnot null there are more: call again with the same path and depth 1, and after set\nto next_after.",
      "after goes with path and depth 1 and with nothing else: sent without a path, with\nanother depth or with none, the call is refused.",
    ])
      expect(offered?.description).toContain(said);

    const page = (after?: string) =>
      callPlanner(
        "read_surface",
        { path: MUTATION, depth: 1, ...(after === undefined ? {} : { after }) },
        token,
      );
    const first = await page();
    expect(first.isError ? first.text : "read").toBe("read");
    const firstLines = first.data["structure"] as string[];
    expect([
      first.data["level_total"],
      first.data["returned"],
      first.data["left_out"],
      first.data["nodes"],
      first.data["next_after"],
    ]).toEqual([320, 149, 171, 150, `${MUTATION}.${field(148)}`]);
    expect(firstLines).toHaveLength(STRUCTURE_MAX_LINES + 1);
    expect(firstLines[0]).toBe(`${MUTATION} · no observations here, 1 below`);
    expect(firstLines[1]).toBe(`${MUTATION}.${field(0)} · no observations`);
    expect(firstLines.at(-1)).toBe(
      `… 171 more nodes under ${MUTATION} after this page: call read_surface again with the same path and depth 1, and after set to the last path above (next_after)`,
    );

    const second = await page(String(first.data["next_after"]));
    const secondLines = second.data["structure"] as string[];
    expect([
      second.data["level_total"],
      second.data["returned"],
      second.data["left_out"],
      second.data["nodes"],
      second.data["next_after"],
    ]).toEqual([320, 150, 21, 150, `${MUTATION}.${field(298)}`]);
    // The parent's line is not sent again, and the page starts after the one before.
    expect(secondLines[0]).toBe(`${MUTATION}.${field(149)} · no observations`);
    // after is matched as a path is: trimmed, a run of whitespace as one space (ST3a
    // review 1, F5). Sent padded, it continues from the same place.
    const padded = await page(
      `  ${String(first.data["next_after"]).replaceAll(" ", "   ")}\n`,
    );
    expect(padded.isError ? padded.text : "read").toBe("read");
    expect(padded.data["structure"]).toEqual(secondLines);
    expect(padded.data["next_after"]).toBe(second.data["next_after"]);

    const third = await page(String(second.data["next_after"]));
    const thirdLines = third.data["structure"] as string[];
    expect([
      third.data["level_total"],
      third.data["returned"],
      third.data["left_out"],
      third.data["next_after"],
    ]).toEqual([320, 21, 0, null]);
    expect(thirdLines).toHaveLength(21);
    expect(thirdLines[1]).toBe(`${MUTATION}.${field(300)} · 1 observation`);
    // Every field once across the three.
    const listed = [...firstLines, ...secondLines, ...thirdLines].filter(
      (line) => line.includes(".field"),
    );
    expect(listed).toHaveLength(320);
    expect(new Set(listed).size).toBe(320);
    // The node a later page listed is read by the path the page printed.
    const node = await callPlanner(
      "read_node_observations",
      { path: (thirdLines[1] ?? "").split(" · ")[0] },
      token,
    );
    expect(node.isError ? node.text : node.data["total"]).toBe(1);

    // after is the path a line printed, whatever kind of node it is: under the host, the
    // rest of the level after its first node, in the same order.
    const under = await callPlanner(
      "read_surface",
      { path: NODE_HOST, depth: 1 },
      token,
    );
    const underLines = under.data["structure"] as string[];
    expect(underLines.length).toBeGreaterThan(2);
    const rest = await callPlanner(
      "read_surface",
      {
        path: NODE_HOST,
        depth: 1,
        after: (underLines[1] ?? "").split(" · ")[0],
      },
      token,
    );
    expect(rest.data["structure"]).toEqual(underLines.slice(2));
    expect(rest.data["returned"]).toBe(underLines.length - 2);

    // The whole listing holds none of the 320: one line for the level.
    const whole = await callPlanner("read_surface", {}, token);
    const wholeLines = whole.data["structure"] as string[];
    expect(wholeLines.filter((line) => line.includes(".field"))).toEqual([]);
    expect(wholeLines).toContain(
      `… 320 nodes under ${MUTATION}, 1 observation below: read_surface(${MUTATION}, depth 1) lists them`,
    );

    // after with anything but (path, depth 1): refused, with the rule and what was sent.
    const RULE =
      "after continues a listing of ONE level — the nodes directly under one node — so it goes with path and depth 1, and with nothing else: read_surface(path, depth 1, after). This call sent after ";
    const END =
      ". A listing of more than one level is not paged: where a level does not fit, its line names the call that lists it. Nothing was read.";
    const sentWith = async (args: Record<string, unknown>) => {
      const refused = await callPlanner("read_surface", args, token);
      expect(refused.isError).toBe(true);
      expect(refused.data["reason"]).toBe("invalid");
      expect(Object.keys(refused.data)).not.toContain("structure");
      return refused.text;
    };
    const AFTER = `${MUTATION}.${field(148)}`;
    expect(await sentWith({ after: AFTER })).toContain(
      `${RULE}without a path${END}`,
    );
    expect(await sentWith({ path: MUTATION, after: AFTER })).toContain(
      `${RULE}without a depth${END}`,
    );
    expect(
      await sentWith({ path: MUTATION, depth: 2, after: AFTER }),
    ).toContain(`${RULE}with depth 2${END}`);
    expect(
      await sentWith({ path: MUTATION, depth: 0, after: AFTER }),
    ).toContain(`${RULE}with depth 0${END}`);
    // Sent as "no after" the way models send an absent argument: not an after at all.
    const none = await callPlanner(
      "read_surface",
      { path: MUTATION, depth: 2, after: "null" },
      token,
    );
    expect(none.isError ? none.text : "read").toBe("read");
  });
});
