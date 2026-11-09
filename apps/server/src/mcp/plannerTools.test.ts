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
 * **The three rules that live inside `add_intent`.** The budget, the duplicate join and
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
import { derivedMessageId } from "../harness/messageId";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Context, Effect, Layer, ManagedRuntime, Redacted } from "effect";

import { dimensionAddress } from "@bit/contracts";

import { multiCaseInput } from "../persistence/fixtures";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { McpCredentials } from "./credentials";
import { PlannerHarnesses } from "./plannerTools";
import { McpCallCounter } from "./server";
import { ControlPlaneEndpoint } from "../http/controlPlane";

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
const HARNESSES = PlannerHarnesses.listing([
  {
    instance_id: "opencode",
    driver: "opencode",
    display_name: "OpenCode",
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
]);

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
        harnessInstanceId: "opencode",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        modelOptions: null,
        harnessSessionId: ATTEMPT.harnessSessionId,
      });
      const recorded = yield* store.recordObservation(
        ATTEMPT,
        multiCaseInput({ operationId: "op-seed-observation" }),
      );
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
        harnessInstanceId: "opencode",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        modelOptions: null,
        harnessSessionId: "ses_other",
      });
      yield* store.openGoal(HOST, {
        operationId: "op-open-goal-met",
        goalId: GOAL_MET,
        title: "A goal a planner will declare met.",
      });

      const planned = yield* store.openRound(HOST, {
        goalId: GOAL,
        roundId: ROUND,
        budget: BUDGET,
        harnessInstanceId: "opencode",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        harnessSessionId: "ses_planner",
      });
      const met = yield* store.openRound(HOST, {
        goalId: GOAL_MET,
        roundId: ROUND_MET,
        budget: BUDGET,
        harnessInstanceId: "opencode",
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
      // A steer this round already delivered (fix 1 nit), for a retry to find by its
      // operation: the tool derives the message id from the round's scope and operation_id.
      yield* store.recordAttemptSteer({
        messageId: derivedMessageId(
          `${TARGET}/round/${ROUND}`,
          "steer_attempt:op-steer-retry",
        ),
        attemptId: ATTEMPT.attemptId,
        intentId: ATTEMPT.intentId,
        roundId: ROUND,
        goalId: GOAL,
        targetId: TARGET,
        callerScope: `${TARGET}/round/${ROUND}`,
        operationId: "op-steer-retry",
        message: "Stay on /api/v2.",
      });

      // A round with a chain (goal-loop slice 4a): one challenger, then the main agent, with
      // two drafts a stage and approval on. Stage 1 is running, with its own credential.
      yield* store.openGoal(HOST, {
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
                harness: "opencode",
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
            pill: { harness: "opencode", model: "gpt-5.6-sol", thinking: null },
          },
        },
      });
      yield* store.startStage(ROUND_CHAIN, 1, {
        harnessSessionId: "ses_challenger",
        instanceId: "opencode",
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
        metRoundToken: Redacted.value(metRound.token),
        workerToken: Redacted.value(worker.token),
      });
    }),
  );
}

const testLayer = Layer.mergeAll(
  ControlPlaneEndpoint.layer({ harnesses: HARNESSES }),
  Seeded.layer,
  McpCredentials.layer,
  McpCallCounter.layer,
  ObservationStore.layer(databaseFile),
).pipe(
  Layer.provideMerge(McpCredentials.layer),
  Layer.provideMerge(McpCallCounter.layer),
  Layer.provideMerge(ObservationStore.layer(databaseFile)),
  Layer.provideMerge(
    TargetStores.ofStore(TARGET).pipe(
      Layer.provide(ObservationStore.layer(databaseFile)),
    ),
  ),
);

const runtime = ManagedRuntime.make(testLayer);

let plannerUrl = "";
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

const callPlanner = async (
  name: string,
  args: Record<string, unknown>,
  bearer: string = roundToken,
) =>
  outcomeOf(
    (await rpc(plannerUrl, "tools/call", { name, arguments: args }, bearer))
      .body,
  );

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
      "add_intent",
      "ask_operator",
      "close_draft",
      "list_harnesses",
      "list_intents",
      "list_observations",
      "list_open_questions",
      "read_attempt",
      "read_drafts",
      "record_round_disposition",
      "resolve_planner_note",
      "steer_attempt",
    ]);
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

  test("a worker attempt is offered the asset tools and not add_intent", async () => {
    const names = await toolNames(workerUrl, workerToken);
    expect(names).toEqual([
      "list_assets",
      "list_attempts",
      "read_attempt",
      "record_asset",
      "record_observation",
    ]);
    expect(names).not.toContain("add_intent");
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
      { name: "add_intent", arguments: {} },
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
    expect(harnesses?.[0]?.["instance_id"]).toBe("opencode");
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
    // A digest: the cases, actors and per-action counts are the briefing's, not this
    // tool's. What is here is what a planner cannot get from prose — the addresses.
    expect(first?.["cases"]).toBeUndefined();
    const dimensions = first?.["untested_dimensions"] as
      Array<Record<string, unknown>> | undefined;
    expect(dimensions?.[0]?.["address"]).toBe(dimension);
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
});

/* ── add_intent ──────────────────────────────────────────────────────────────── */

describe("add_intent", () => {
  test("a round commits an anchored intent that appears under the goal", async () => {
    const anchor = observationId;
    const outcome = await callPlanner("add_intent", {
      operation_id: "op-anchored",
      question:
        "Does the limiter reset on a new window for a rotated client id?",
      anchor_observation_ids: [anchor],
      addresses_dimension: dimension,
      suggested_instance_id: "opencode",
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
    expect(stored?.suggestion.instanceId).toBe("opencode");
  });

  test("the same operation_id replays and does not spend the budget twice", async () => {
    // The whole reason the intent id is **derived** from the caller scope and the
    // operation id rather than minted: a fresh id would hash differently, and the receipt
    // would refuse the retry as a conflict — turning the one mechanism that makes a lost
    // response safe into a refusal.
    const anchor = observationId;
    const again = await callPlanner("add_intent", {
      operation_id: "op-anchored",
      question:
        "Does the limiter reset on a new window for a rotated client id?",
      anchor_observation_ids: [anchor],
      addresses_dimension: dimension,
      suggested_instance_id: "opencode",
      suggested_model: "gpt-5.6-sol",
    });
    expect(again.isError).toBe(false);
    expect(again.data["replayed"]).toBe(true);
    expect(again.data["intents_added"]).toBe(1);
  });

  test("a duplicate is refused naming what it duplicates", async () => {
    const outcome = await callPlanner("add_intent", {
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
    const outcome = await callPlanner("add_intent", {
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
      const filled = await callPlanner("add_intent", {
        operation_id: `op-fill-${String(index)}`,
        question: `A top-level direction, number ${String(index)}.`,
        anchor_observation_ids: [],
        addresses_dimension: null,
      });
      expect(filled.isError).toBe(false);
      expect(filled.data["intents_added"]).toBe(index);
    }

    const refused = await callPlanner("add_intent", {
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
    // The seeded intent plus the three the round added.
    expect(intents).toHaveLength(4);
  });
});

/* ── record_round_disposition ────────────────────────────────────────────────── */

describe("record_round_disposition", () => {
  test("a disposition can still be recorded after the budget is spent", async () => {
    // The requirement the budget refusal's own sentence promises. It holds because the
    // budget lives on the `add_intent` path alone and this write consults it nowhere —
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
            },
          },
          metRoundToken,
        )
      ).body,
    );
    expect(outcome.isError).toBe(false);
    expect(outcome.data["goal_ended"]).toBe(true);

    const goal = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) => store.loadGoal(GOAL_MET)),
    );
    expect(goal?.status).toBe("completed_met");
    // The one disposition with a consequence beyond the round, and the record says who.
    expect(goal?.endedBy).toBe("planner");
    expect(goal?.endReason).toContain("establish the objective");
  });

  test("add_intent under the ended goal is refused, naming the status", async () => {
    // Ruling 2: ending a goal interrupts nothing, so this round's credential still works —
    // `checkRoundAuthority` has four checks and no goal-status check, deliberately. What
    // ending a goal stops is dispatch, and `add_intent` is the last dispatch-shaped gap.
    const outcome = outcomeOf(
      (
        await rpc(
          plannerUrl,
          "tools/call",
          {
            name: "add_intent",
            arguments: {
              operation_id: "op-after-met",
              question: "Work under a goal that is over.",
              anchor_observation_ids: [],
              addresses_dimension: null,
            },
          },
          metRoundToken,
        )
      ).body,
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
  test("it is offered exactly the challenger tools: no add_intent, nothing that stops a worker", async () => {
    const names = await toolNames(challengerUrl, challengerToken);
    expect(names).toEqual([
      "append_suggestion",
      "list_intents",
      "list_observations",
      "list_open_questions",
      "read_drafts",
      "save_draft",
    ]);
    for (const forbidden of [
      "add_intent",
      "close_draft",
      "record_round_disposition",
      "record_observation",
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

  test("naming add_intent on its own endpoint reaches no such tool and creates nothing", async () => {
    const before = await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        store.intentsForGoal(GOAL_CHAIN),
      ),
    );
    const response = await rpc(
      challengerUrl,
      "tools/call",
      {
        name: "add_intent",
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
      "add_intent",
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
      "add_intent",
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
        pill: { harness: "opencode", model: "gpt-6.1-terra", thinking: null },
        from: "stage",
        stage: 1,
      },
    ]);
  });
});

/* ── Reading and steering attempts (goal-loop slice 5a) ─────────────────────── */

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

describe("steer_attempt is the main agent's, for its own goal's running workers", () => {
  test("another goal's attempt is refused as such", async () => {
    const steered = await callPlanner("steer_attempt", {
      operation_id: "op-steer-other",
      attempt_id: "attempt-other",
      message: "Look elsewhere.",
    });
    expect(steered.isError).toBe(true);
    expect(steered.data).toMatchObject({ reason: "other_goal" });
  });

  test("an attempt nobody recorded is refused, and one not running here is not_running", async () => {
    const unknown = await callPlanner("steer_attempt", {
      operation_id: "op-steer-unknown",
      attempt_id: "attempt-nonesuch",
      message: "Hello.",
    });
    expect(unknown.data).toMatchObject({ reason: "unknown_attempt" });
    // This suite runs no worker, so the goal's own attempt is not running here.
    const idle = await callPlanner("steer_attempt", {
      operation_id: "op-steer-idle",
      attempt_id: ATTEMPT.attemptId,
      message: "Hello.",
    });
    expect(idle.data).toMatchObject({ reason: "not_running" });
  });

  test("a retry with the same operation_id replays the stored answer, not already_steered", async () => {
    const retried = await callPlanner("steer_attempt", {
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
    const fresh = await callPlanner("steer_attempt", {
      operation_id: "op-steer-new",
      attempt_id: ATTEMPT.attemptId,
      message: "Something else.",
    });
    expect(fresh.data).toMatchObject({ reason: "not_running" });
  });

  test("a challenger has no steer_attempt: not on its endpoint, and refused at the planner's", async () => {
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
  });
});

/* ── Custom workers (goal-loop slice 5b) ─────────────────────────────────────── */

describe("the main agent names a worker definition", () => {
  test("list_harnesses lists the active worker definitions; add_intent takes one, and refuses an archived or unknown one", async () => {
    await runtime.runPromise(
      Effect.flatMap(ObservationStore, (store) =>
        Effect.gen(function* () {
          const parts = (text: string) => ({
            description: { value: text, basedOnRevision: null },
            opening: {
              value: [{ kind: "text" as const, text }],
              basedOnRevision: null,
            },
            followUp: null,
            resume: null,
          });
          yield* store.saveDefinitionEdit(
            TARGET,
            "worker-race",
            "worker",
            parts("Sends each request twice at once."),
            0,
          );
          const old = yield* store.saveDefinitionEdit(
            TARGET,
            "worker-old",
            "worker",
            parts("An earlier race worker."),
            0,
          );
          yield* store.setDefinitionArchived(
            TARGET,
            "worker-old",
            true,
            old.version,
          );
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
        built_in: true,
      },
      {
        id: "worker-race",
        description: "Sends each request twice at once.",
        built_in: false,
      },
    ]);

    for (const [name, words] of [
      ["worker-old", "is archived"],
      ["worker-nobody-made", "is not a worker definition this target has"],
      ["challenger", "is not a worker definition this target has"],
    ] as const) {
      const refused = await callPlanner(
        "add_intent",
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
      "add_intent",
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
        pill: { harness: "opencode", model: "gpt-5.6-sol", thinking: null },
        from: "default",
        stage: null,
      },
    ]);
  });
});
