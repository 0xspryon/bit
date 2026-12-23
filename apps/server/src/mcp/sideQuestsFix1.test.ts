/**
 * Side-quests, F8b fix round 1, over the real planner endpoint: real HTTP, a real SQLite file,
 * the round's own credential.
 *
 * What it pins:
 *
 * - **a challenger's side-quest reaches the operator through a draft** (RV-M1) — saved with
 *   `side_quest_why`, read back by the main agent, and promoted it lands as a proposed
 *   side-quest with the challenger's why, as `propose_intent` would: held whatever the goal's
 *   approval setting, counted against the round's budget, and refused naming the intent when
 *   the goal already has its question;
 * - **a declined side-quest is not re-created by another door** (RV-L2) —
 *   `create_exploration_intent` with the question of a side-quest the operator declined is
 *   answered with the decline and its reason, and nothing is created;
 * - **a known question is answered before read-before-build** (RV-L3) — a proposal whose
 *   question the goal already has is answered with that intent though its anchor is unread,
 *   where a new one with the same anchor is refused `unread`;
 * - **a proposal counts against the round's budget** (RV-L3) — proposals and intents share
 *   one limit, and a proposal past it is refused `budget_spent`;
 * - **a waiting side-quest raises "Needs your attention"** (RV-M2) — on a running and a
 *   paused goal, beside more open intents than it; and (fix 2, RV2-M1) on an ended one too,
 *   by the operator or by the planner's `objective_met`, where it stays proposed;
 * - **the duplicate check keeps case** (RV-N1) — paths are case-sensitive; spacing is all it
 *   ignores.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Layer, ManagedRuntime, Redacted, Scope } from "effect";

import { ControlPlaneEndpoint } from "../http/controlPlane";
import { multiCaseInput, openStartedGoal } from "../persistence/fixtures";
import {
  ObservationStore,
  operatorScope,
  type AttemptCaller,
} from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { McpCredentials } from "./credentials";
import { McpCallCounter } from "./server";

const directory = mkdtempSync(join(tmpdir(), "bit-side-quests-fix1-"));
const databaseFile = join(directory, "hunt.sqlite");

const TARGET = "target-1";
/** The goal most tests propose in, with a recorded observation and a round of 10. */
const GOAL = "goal-fix";
/** A goal whose round may add two intents, for the budget. */
const GOAL_BUDGET = "goal-budget";
/** A goal planned by a chain: one challenger, then the main agent; approval off. */
const GOAL_CHAIN = "goal-chain";
const ROUND_CHAIN = "rnd-chain";
const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET } as const;

const SEEDED: AttemptCaller = {
  _tag: "attempt",
  callerScope: `${TARGET}/attempt-seed`,
  targetId: TARGET,
  intentId: "intent-seed",
  attemptId: "attempt-seed",
  harnessSessionId: "ses_seed_worker",
  workerId: "worker-seed",
  attemptFence: 0,
};
const SEEDED_QUESTION =
  "Is the order export limited to the caller's own orders?";

const store = Layer.fresh(ObservationStore.layer(databaseFile));
const runtime = ManagedRuntime.make(
  ControlPlaneEndpoint.layer({}).pipe(
    Layer.provideMerge(McpCredentials.layer),
    Layer.provideMerge(McpCallCounter.layer),
    Layer.provideMerge(TargetStores.ofStore(TARGET).pipe(Layer.provide(store))),
    Layer.provideMerge(store),
  ),
);
const grants = Scope.makeUnsafe();

const withStore = <A, E>(
  use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
): Promise<A> => runtime.runPromise(Effect.flatMap(ObservationStore, use));

let plannerUrl = "";
let challengerUrl = "";
let challengerToken = "";
let observationId = "";
const tokens = new Map<string, string>();

const issue = (goalId: string, roundId: string) =>
  runtime.runPromise(
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials
        .issue({
          _tag: "round",
          targetId: TARGET,
          goalId,
          roundId,
          roundFence: 0,
        })
        .pipe(
          Scope.provide(grants),
          Effect.map((issued) => Redacted.value(issued.token)),
        ),
    ),
  );

beforeAll(async () => {
  observationId = await withStore((store) =>
    Effect.gen(function* () {
      yield* store.seedAttempt({
        targetId: TARGET,
        goalId: GOAL,
        goal: "Each account sees only its own orders.",
        intentId: SEEDED.intentId,
        question: SEEDED_QUESTION,
        attemptId: SEEDED.attemptId,
        workerId: SEEDED.workerId,
        harnessInstanceId: "pi",
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        modelOptions: null,
        harnessSessionId: SEEDED.harnessSessionId,
      });
      const recorded = yield* store.recordObservation(
        SEEDED,
        multiCaseInput({ operationId: "op-seed-observation" }),
      );
      yield* openStartedGoal(store, HOST, {
        operationId: "op-open-budget",
        goalId: GOAL_BUDGET,
        title: "A goal whose round may add two intents.",
      });
      for (const [goalId, roundId, budget] of [
        [GOAL, "rnd-fix", 10],
        [GOAL_BUDGET, "rnd-budget", 2],
      ] as const)
        yield* store.openRound(HOST, {
          goalId,
          roundId,
          budget,
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          harnessSessionId: `ses_${roundId}`,
        });
      yield* openStartedGoal(store, HOST, {
        operationId: "op-open-chain",
        goalId: GOAL_CHAIN,
        title: "Each account sees only its own orders, planned by a chain.",
      });
      yield* store.openRound(HOST, {
        goalId: GOAL_CHAIN,
        roundId: ROUND_CHAIN,
        budget: 3,
        harnessInstanceId: null,
        providerId: null,
        modelId: null,
        harnessSessionId: null,
        chain: {
          plannerChain: [
            {
              definitionId: "challenger",
              brief: "Look for what the record missed.",
              pill: { harness: "pi", model: "gpt-6.1-terra", thinking: null },
            },
            {
              definitionId: "main-agent",
              brief: "",
              pill: { harness: null, model: null, thinking: null },
            },
          ],
          intentsPerRound: 3,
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
      return recorded.observationId;
    }),
  );
  plannerUrl = await runtime.runPromise(
    Effect.map(ControlPlaneEndpoint, (endpoint) => endpoint.plannerMcpUrl),
  );
  challengerUrl = await runtime.runPromise(
    Effect.map(ControlPlaneEndpoint, (endpoint) => endpoint.challengerMcpUrl),
  );
  challengerToken = await runtime.runPromise(
    Effect.flatMap(McpCredentials, (credentials) =>
      credentials
        .issue({
          _tag: "challenger",
          targetId: TARGET,
          goalId: GOAL_CHAIN,
          roundId: ROUND_CHAIN,
          stage: 1,
          roundFence: 0,
        })
        .pipe(
          Scope.provide(grants),
          Effect.map((issued) => Redacted.value(issued.token)),
        ),
    ),
  );
  tokens.set(GOAL_CHAIN, await issue(GOAL_CHAIN, ROUND_CHAIN));
  tokens.set(GOAL, await issue(GOAL, "rnd-fix"));
  tokens.set(GOAL_BUDGET, await issue(GOAL_BUDGET, "rnd-budget"));
});

afterAll(async () => {
  await runtime.dispose();
  rmSync(directory, { recursive: true, force: true });
});

/* ── MCP over HTTP ────────────────────────────────────────────────────────── */

let nextId = 1;
const PROTOCOL_VERSION = "2026-07-28";

interface Answer {
  readonly isError: boolean;
  readonly text: string;
  readonly data: Record<string, unknown>;
}

const callWith = async (
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Answer> => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const raw = await response.text();
  const body = raw.startsWith("{")
    ? (JSON.parse(raw) as Record<string, unknown>)
    : {};
  const result = body["result"] as
    { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
  const error = body["error"] as { message?: string } | undefined;
  const text = result?.content?.[0]?.text ?? error?.message ?? "";
  return {
    isError: result?.isError === true || error !== undefined,
    text,
    data: text.startsWith("{")
      ? (JSON.parse(text) as Record<string, unknown>)
      : {},
  };
};

const call = (
  name: string,
  args: Record<string, unknown>,
  goalId: string = GOAL,
): Promise<Answer> =>
  callWith(plannerUrl, tokens.get(goalId) ?? "", name, args);

/** A side-quest proposal; the target has no surface tree, so `nodes` is empty. */
const propose = (
  operationId: string,
  question: string,
  options: {
    readonly goalId?: string;
    readonly anchors?: readonly string[];
  } = {},
) =>
  call(
    "propose_intent",
    {
      operation_id: operationId,
      question,
      why: "Outside this goal's objective, and worth testing anyway.",
      nodes: [],
      ...(options.anchors === undefined
        ? {}
        : { anchor_observation_ids: options.anchors }),
    },
    options.goalId ?? GOAL,
  );

const create = (operationId: string, question: string, goalId: string = GOAL) =>
  call(
    "create_exploration_intent",
    {
      operation_id: operationId,
      question,
      anchor_observation_ids: [],
      nodes: [],
    },
    goalId,
  );

const intentCount = (goalId: string = GOAL) =>
  withStore((store) => store.intentsForGoal(goalId)).then(
    (intents) => intents.length,
  );

/* ── Tests ────────────────────────────────────────────────────────────────── */

describe("a known question is answered before read-before-build (RV-L3)", () => {
  test("with an unread anchor, a question the goal has is answered with that intent; a new one is refused unread and nothing is written", async () => {
    const before = await intentCount();
    const known = await propose("op-known-1", `  ${SEEDED_QUESTION}  `, {
      anchors: [observationId],
    });
    expect(known.isError).toBe(false);
    expect(known.data["existing"]).toBe(true);
    expect(known.data["intent_id"]).toBe(SEEDED.intentId);
    expect(known.data["status"]).toBe("open");

    const fresh = await propose(
      "op-new-1",
      "Does the invoice PDF of another account download?",
      { anchors: [observationId] },
    );
    expect(fresh.isError).toBe(true);
    expect(fresh.data["reason"]).toBe("unread");
    expect(await intentCount()).toBe(before);

    // Read, and the same operation goes through: a refusal wrote no receipt.
    const read = await call("read_observation", {
      observation_id: observationId,
    });
    expect(read.isError).toBe(false);
    const landed = await propose(
      "op-new-1",
      "Does the invoice PDF of another account download?",
      { anchors: [observationId] },
    );
    expect(landed.isError).toBe(false);
    expect(landed.data["existing"]).toBe(false);
    expect(landed.data["status"]).toBe("proposed");
    expect(await intentCount()).toBe(before + 1);
  });
});

describe("a proposal counts against the round's budget (RV-L3)", () => {
  test("proposals and intents share the round's limit; past it both are refused budget_spent", async () => {
    const first = await propose("op-b-1", "Is the admin export reachable?", {
      goalId: GOAL_BUDGET,
    });
    expect(first.isError).toBe(false);
    expect(first.data["intents_added"]).toBe(1);
    expect(first.data["intents_remaining"]).toBe(1);
    const second = await create(
      "op-b-2",
      "Does PUT /orders/{id} change another account's order?",
      GOAL_BUDGET,
    );
    expect(second.isError).toBe(false);
    expect(second.data["intents_added"]).toBe(2);
    const third = await propose("op-b-3", "Is the profile API rate limited?", {
      goalId: GOAL_BUDGET,
    });
    expect(third.isError).toBe(true);
    expect(third.data["reason"]).toBe("budget_spent");
    const fourth = await create(
      "op-b-4",
      "Does DELETE /orders/{id} remove another account's order?",
      GOAL_BUDGET,
    );
    expect(fourth.isError).toBe(true);
    expect(fourth.data["reason"]).toBe("budget_spent");
    expect(await intentCount(GOAL_BUDGET)).toBe(2);
    // A known question is still answered with the budget spent, and spends nothing.
    const known = await propose("op-b-5", "Is the admin export reachable?", {
      goalId: GOAL_BUDGET,
    });
    expect(known.isError).toBe(false);
    expect(known.data["existing"]).toBe(true);
  });
});

describe("a declined side-quest is not re-created by another door (RV-L2)", () => {
  test("create_exploration_intent with its question is answered with the decline and its reason, and nothing is created", async () => {
    const made = await propose(
      "op-declined-1",
      "Does GET /api/users/bob return bob's address to alice?",
    );
    const declinedId = String(made.data["intent_id"]);
    await withStore((store) =>
      store.rejectIntent(HOST, {
        operationId: "op-decline-1",
        intentId: declinedId,
        reason: "Profiles belong to the account-settings engagement.",
      }),
    );
    const before = await intentCount();
    const again = await create(
      "op-again-1",
      "Does GET  /api/users/bob return bob's address to alice? ",
    );
    expect(again.isError).toBe(true);
    expect(again.data["reason"]).toBe("duplicate");
    expect(again.data["duplicate_of"]).toBe(declinedId);
    expect(String(again.data["detail"])).toContain(
      "declined this question as a side-quest",
    );
    expect(String(again.data["detail"])).toContain(
      "Profiles belong to the account-settings engagement.",
    );
    expect(await intentCount()).toBe(before);
    // Its decline's record says it was a side-quest's, for the live feed (RV-L4).
    const events = await withStore((store) => store.eventsAfter(0));
    const record = events.find(
      (each) =>
        each.kind === "intent.rejected" && each.subjectId === declinedId,
    );
    expect(record?.payload).toMatchObject({
      from: "proposed",
      sideQuest: true,
    });
  });

  test("an open intent the operator rejected is not a declined side-quest: its question may be asked again", async () => {
    const own = await create("op-own-r", "Is the order search paginated?");
    await withStore((store) =>
      store.rejectIntent(HOST, {
        operationId: "op-reject-own-r",
        intentId: String(own.data["intent_id"]),
        reason: "Not now.",
      }),
    );
    const again = await create("op-own-r2", "Is the order search paginated?");
    expect(again.isError).toBe(false);
  });
});

describe("the duplicate check keeps case (RV-N1)", () => {
  test("two paths that differ only in case are two questions; spacing alone is the same question", async () => {
    const upper = await propose(
      "op-case-1",
      "Does GET /api/Admin/Export answer without a session?",
    );
    expect(upper.data["existing"]).toBe(false);
    const lower = await propose(
      "op-case-2",
      "Does GET /api/admin/export answer without a session?",
    );
    expect(lower.data["existing"]).toBe(false);
    expect(lower.data["intent_id"]).not.toBe(upper.data["intent_id"]);
    const spaced = await propose(
      "op-case-3",
      "  Does GET /api/Admin/Export   answer without a session? ",
    );
    expect(spaced.data["existing"]).toBe(true);
    expect(spaced.data["intent_id"]).toBe(upper.data["intent_id"]);
  });
});

describe("a challenger's side-quest reaches the operator through a draft (RV-M1)", () => {
  const SIDE_QUEST_WHY =
    "Profiles are not orders, so it is outside this goal; but bob's address leaked to alice.";
  const draft = (
    operationId: string,
    thesis: string,
    sideQuestWhy?: string | null,
  ) =>
    callWith(challengerUrl, challengerToken, "save_draft", {
      operation_id: operationId,
      thesis,
      conditions: "alice signed in, bob's id known",
      requests: "GET /api/users/bob as alice",
      why_new: "No intent of this goal touches profiles.",
      ...(sideQuestWhy === undefined ? {} : { side_quest_why: sideQuestWhy }),
    });
  let sideQuestDraftId = "";
  let knownDraftId = "";
  let ordinaryDraftId = "";

  test("a challenger saves a side-quest as a draft with its why, and the main agent reads it marked", async () => {
    const saved = await draft(
      "op-draft-sq",
      "GET /api/users/{id} returns another account's profile.",
      SIDE_QUEST_WHY,
    );
    expect(saved.isError).toBe(false);
    sideQuestDraftId = String(saved.data["draft_id"]);
    const known = await draft(
      "op-draft-known",
      "GET /api/users/{id} returns another account's email.",
      "Also profiles.",
    );
    knownDraftId = String(known.data["draft_id"]);
    // "null" and a blank why are an ordinary draft (the optional-nulls rule).
    const ordinary = await draft(
      "op-draft-plain",
      "PUT /orders/{id} changes another account's order.",
      "null",
    );
    ordinaryDraftId = String(ordinary.data["draft_id"]);

    const read = await call("read_drafts", {}, GOAL_CHAIN);
    const drafts = read.data["drafts"] as Array<Record<string, unknown>>;
    const byId = (id: string) => drafts.find((each) => each["draft_id"] === id);
    expect(byId(sideQuestDraftId)?.["side_quest_why"]).toBe(SIDE_QUEST_WHY);
    expect(byId(ordinaryDraftId)).not.toHaveProperty("side_quest_why");
  });

  test("promoted, it lands as a proposed side-quest with the challenger's why, though the goal asks no approval, and counts against the budget", async () => {
    const promoted = await call(
      "create_exploration_intent",
      {
        operation_id: "op-promote-sq",
        question: "Does GET /api/users/bob return bob's profile to alice?",
        anchor_observation_ids: [],
        nodes: [],
        from_draft_id: sideQuestDraftId,
      },
      GOAL_CHAIN,
    );
    expect(promoted.isError).toBe(false);
    expect(promoted.data["status"]).toBe("proposed");
    expect(promoted.data["intents_added"]).toBe(1);
    const stored = await withStore((store) =>
      store.intent(String(promoted.data["intent_id"])),
    );
    expect(stored?.status).toBe("proposed");
    expect(stored?.promotion?.approvalBy).toBe("side_quest");
    expect(stored?.promotion?.approvalReason).toBe(SIDE_QUEST_WHY);
    expect(stored?.promotion?.draftId).toBe(sideQuestDraftId);
  });

  test("a side-quest draft whose question the goal already has is refused naming that intent, and the draft stays unused", async () => {
    const before = await intentCount(GOAL_CHAIN);
    const again = await call(
      "create_exploration_intent",
      {
        operation_id: "op-promote-known",
        question: "Does GET /api/users/bob  return bob's profile to alice?",
        anchor_observation_ids: [],
        nodes: [],
        from_draft_id: knownDraftId,
      },
      GOAL_CHAIN,
    );
    expect(again.isError).toBe(true);
    expect(again.data["reason"]).toBe("duplicate");
    expect(String(again.data["detail"])).toContain("proposed side-quest");
    expect(await intentCount(GOAL_CHAIN)).toBe(before);
    const read = await call("read_drafts", {}, GOAL_CHAIN);
    const drafts = read.data["drafts"] as Array<Record<string, unknown>>;
    expect(
      drafts.find((each) => each["draft_id"] === knownDraftId)?.["intent_id"],
    ).toBeNull();
  });

  test("an ordinary draft promoted is an ordinary open intent", async () => {
    const promoted = await call(
      "create_exploration_intent",
      {
        operation_id: "op-promote-plain",
        question: "Does PUT /orders/{id} change another account's order?",
        anchor_observation_ids: [],
        nodes: [],
        from_draft_id: ordinaryDraftId,
      },
      GOAL_CHAIN,
    );
    expect(promoted.isError).toBe(false);
    expect(promoted.data["status"]).toBe("open");
    const stored = await withStore((store) =>
      store.intent(String(promoted.data["intent_id"])),
    );
    expect(stored?.promotion?.approvalBy).toBeNull();
  });
});

describe("a waiting side-quest raises Needs your attention (RV-M2), one goal per state", () => {
  /**
   * A goal with three intents of its own and one side-quest proposed beside them: the
   * side-quest is a quarter of what is unsettled, below the half that "approvals" asks for,
   * so only the side-quest reason can raise the flag. Returns the side-quest's intent id.
   */
  const goalWithSideQuest = async (goalId: string): Promise<string> => {
    const roundId = `rnd-${goalId}`;
    await withStore((store) =>
      Effect.gen(function* () {
        yield* openStartedGoal(store, HOST, {
          operationId: `op-open-${goalId}`,
          goalId,
          title: "A goal with one side-quest beside its own work.",
          // A knowledge goal (round goaldef): its planner may close it met with no finding.
          endsOnFinding: false,
        });
        yield* store.openRound(HOST, {
          goalId,
          roundId,
          budget: 5,
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          harnessSessionId: `ses_${roundId}`,
        });
      }),
    );
    tokens.set(goalId, await issue(goalId, roundId));
    for (const [n, question] of [
      [1, "Does GET /orders/{id} return another account's order?"],
      [2, "Does PUT /orders/{id} change another account's order?"],
      [3, "Is the order export limited to the caller?"],
    ] as const)
      expect(
        (await create(`op-${goalId}-${String(n)}`, question, goalId)).isError,
      ).toBe(false);
    expect((await goalNow(goalId))?.attention).toEqual({
      needed: false,
      reasons: [],
    });
    const proposed = await propose(
      `op-${goalId}-sq`,
      "Does GET /api/users/bob return bob's profile to alice?",
      { goalId },
    );
    expect(proposed.data["status"]).toBe("proposed");
    return String(proposed.data["intent_id"]);
  };
  const goalNow = (goalId: string) =>
    withStore((store) => store.loadGoal(goalId));

  test("running: one side-quest beside three open intents asks for the operator, as side-quests, not approvals", async () => {
    await goalWithSideQuest("goal-att-running");
    const running = await goalNow("goal-att-running");
    expect(running?.status).toBe("running");
    expect(running?.sideQuestsWaiting).toBe(1);
    expect(running?.attention).toEqual({
      needed: true,
      reasons: ["side_quests"],
    });
  });

  test("paused: the same side-quest still asks for the operator", async () => {
    await goalWithSideQuest("goal-att-paused");
    await withStore((store) =>
      store.setGoalPaused(HOST, "goal-att-paused", true),
    );
    const paused = await goalNow("goal-att-paused");
    expect(paused?.status).toBe("paused");
    expect(paused?.sideQuestsWaiting).toBe(1);
    expect(paused?.attention).toEqual({
      needed: true,
      reasons: ["side_quests"],
    });
  });

  test("ended by the operator: the side-quest still asks for the operator, and stays proposed (fix 2, RV2-M1)", async () => {
    const intentId = await goalWithSideQuest("goal-att-ended");
    await withStore((store) =>
      store.endGoal(HOST, {
        operationId: "op-end-goal-att-ended",
        goalId: "goal-att-ended",
        status: "ended",
        endedBy: "operator",
        reason: "",
      }),
    );
    const ended = await goalNow("goal-att-ended");
    expect(ended?.status).toBe("ended");
    expect(ended?.attention).toEqual({
      needed: true,
      reasons: ["side_quests"],
    });
    expect(ended?.sideQuestsWaiting).toBe(1);
    const stillProposed = await withStore((store) => store.intent(intentId));
    expect(stillProposed?.status).toBe("proposed");
  });

  test("ended by the planner in the round that proposed it (objective_met): the side-quest asks for the operator (fix 2, RV2-M1)", async () => {
    const intentId = await goalWithSideQuest("goal-att-met");
    const met = await call(
      "record_round_disposition",
      {
        disposition: "objective_met",
        rationale:
          "The recorded observations establish the objective; nothing further is needed.",
        no_finding_reason:
          "The question is answered; there is nothing to report.",
      },
      "goal-att-met",
    );
    expect(met.isError).toBe(false);
    expect(met.data["goal_ended"]).toBe(true);
    const ended = await goalNow("goal-att-met");
    expect(ended?.status).toBe("completed_met");
    expect(ended?.attention).toEqual({
      needed: true,
      reasons: ["side_quests"],
    });
    expect(ended?.sideQuestsWaiting).toBe(1);
    // Decline is all that is left: Approve is refused on an ended goal.
    const approved = await withStore((store) =>
      Effect.flip(store.approveIntent(HOST, intentId)),
    );
    expect(approved._tag).toBe("MutationError");
    expect("detail" in approved ? approved.detail : "").toContain(
      "completed_met",
    );
  });
});

/* ── Fix 2 ────────────────────────────────────────────────────────────────── */

describe("one draft, one proposal (fix 2, RV2-L1)", () => {
  const GOAL_TWO = "goal-two-doors";
  const ROUND_TWO = "rnd-two-doors";
  let challenger = "";
  const draft = (operationId: string, thesis: string, sideQuestWhy?: string) =>
    callWith(challengerUrl, challenger, "save_draft", {
      operation_id: operationId,
      thesis,
      conditions: "alice signed in, bob's id known",
      requests: "GET /api/users/bob as alice",
      why_new: "No intent of this goal touches profiles.",
      ...(sideQuestWhy === undefined ? {} : { side_quest_why: sideQuestWhy }),
    });
  const promote = (operationId: string, question: string, draftId: string) =>
    call(
      "create_exploration_intent",
      {
        operation_id: operationId,
        question,
        anchor_observation_ids: [],
        nodes: [],
        from_draft_id: draftId,
      },
      GOAL_TWO,
    );
  const proposeFrom = (
    operationId: string,
    question: string,
    draftId: string,
  ) =>
    call(
      "propose_intent",
      {
        operation_id: operationId,
        question,
        why: "Profiles are not orders: outside this goal, and worth testing.",
        nodes: [],
        from_draft_id: draftId,
      },
      GOAL_TWO,
    );
  const draftsNow = async () =>
    (await call("read_drafts", {}, GOAL_TWO)).data["drafts"] as Array<
      Record<string, unknown>
    >;

  beforeAll(async () => {
    await withStore((store) =>
      Effect.gen(function* () {
        yield* openStartedGoal(store, HOST, {
          operationId: "op-open-two-doors",
          goalId: GOAL_TWO,
          title: "Each account sees only its own orders, by two doors.",
        });
        yield* store.openRound(HOST, {
          goalId: GOAL_TWO,
          roundId: ROUND_TWO,
          budget: 2,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
          chain: {
            plannerChain: [
              {
                definitionId: "challenger",
                brief: "Look for what the record missed.",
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
        yield* store.startStage(ROUND_TWO, 1, {
          harnessSessionId: "ses_challenger_two",
          instanceId: "pi",
          providerId: "openai",
          modelId: "gpt-6.1-terra",
          thinking: null,
          message: "the stage's message",
          givenDrafts: 0,
          givenSuggestions: 0,
        });
      }),
    );
    challenger = await runtime.runPromise(
      Effect.flatMap(McpCredentials, (credentials) =>
        credentials
          .issue({
            _tag: "challenger",
            targetId: TARGET,
            goalId: GOAL_TWO,
            roundId: ROUND_TWO,
            stage: 1,
            roundFence: 0,
          })
          .pipe(
            Scope.provide(grants),
            Effect.map((issued) => Redacted.value(issued.token)),
          ),
      ),
    );
    tokens.set(GOAL_TWO, await issue(GOAL_TWO, ROUND_TWO));
  });

  let proposalId = "";
  let sideQuestDraftId = "";
  let ordinaryDraftId = "";

  test("propose_intent with from_draft_id links the draft to the proposal, with the main agent's why", async () => {
    sideQuestDraftId = String(
      (
        await draft(
          "op-two-sq",
          "GET /api/users/{id} returns another account's profile.",
          "Profiles are not orders, but bob's address leaked to alice.",
        )
      ).data["draft_id"],
    );
    ordinaryDraftId = String(
      (
        await draft(
          "op-two-plain",
          "GET /api/users/{id} answers alice for bob.",
        )
      ).data["draft_id"],
    );
    const proposed = await proposeFrom(
      "op-two-propose",
      "Does GET /api/users/bob return bob's email, phone and address to alice?",
      sideQuestDraftId,
    );
    expect(proposed.isError).toBe(false);
    expect(proposed.data["existing"]).toBe(false);
    expect(proposed.data["status"]).toBe("proposed");
    expect(proposed.data["intents_added"]).toBe(1);
    proposalId = String(proposed.data["intent_id"]);
    // The draft is used: it reads as the proposal's, not "Not promoted.".
    expect(
      (await draftsNow()).find(
        (each) => each["draft_id"] === sideQuestDraftId,
      )?.["intent_id"],
    ).toBe(proposalId);
    const stored = await withStore((store) => store.intent(proposalId));
    expect(stored?.promotion).toMatchObject({
      draftId: sideQuestDraftId,
      approvalBy: "side_quest",
      approvalReason:
        "Profiles are not orders: outside this goal, and worth testing.",
    });
  });

  test("a later promotion of that draft, reworded, is refused naming the proposal, before the budget: no second slot", async () => {
    // The round's second and last slot goes to an intent of the goal's own.
    expect(
      (await create("op-two-own", "Is the order export limited?", GOAL_TWO))
        .data["intents_added"],
    ).toBe(2);
    const before = await intentCount(GOAL_TWO);
    const again = await promote(
      "op-two-promote",
      "Can alice read bob's profile with GET /api/users/bob?",
      sideQuestDraftId,
    );
    expect(again.isError).toBe(true);
    expect(again.data["reason"]).toBe("draft_used");
    const detail = String(again.data["detail"]);
    expect(detail).toContain(proposalId);
    expect(detail).toContain("proposed side-quest");
    expect(detail).toContain("no budget was spent");
    expect(await intentCount(GOAL_TWO)).toBe(before);
  });

  test("a later proposal from that draft, in other words, is answered with the proposal", async () => {
    const again = await proposeFrom(
      "op-two-propose-again",
      "Can alice read bob's profile with GET /api/users/bob?",
      sideQuestDraftId,
    );
    expect(again.isError).toBe(false);
    expect(again.data["existing"]).toBe(true);
    expect(again.data["intent_id"]).toBe(proposalId);
    expect(again.data["status"]).toBe("proposed");
    expect(again.data["intents_added"]).toBe(2);
  });

  test("a draft this round did not save is refused unknown_draft", async () => {
    const unknown = await proposeFrom(
      "op-two-unknown",
      "Is the profile API rate limited?",
      "drf_not_saved",
    );
    expect(unknown.isError).toBe(true);
    expect(unknown.data["reason"]).toBe("unknown_draft");
  });

  test("the proposal's operation id reused without from_draft_id is a conflict: the draft is part of the request (Follow-ups C, RV3-N4)", async () => {
    const reused = await call(
      "propose_intent",
      {
        operation_id: "op-two-propose",
        question:
          "Does GET /api/users/bob return bob's email, phone and address to alice?",
        why: "Profiles are not orders: outside this goal, and worth testing.",
        nodes: [],
      },
      GOAL_TWO,
    );
    expect(reused.isError).toBe(true);
    expect(reused.data["reason"]).toBe("conflict");
  });

  test("a waiting side-quest's question is not promoted from an ordinary draft (RV2-L2)", async () => {
    const before = await intentCount(GOAL_TWO);
    const promoted = await promote(
      "op-two-plain-promote",
      "Does GET /api/users/bob return bob's email, phone and address to alice?",
      ordinaryDraftId,
    );
    expect(promoted.isError).toBe(true);
    expect(promoted.data["reason"]).toBe("duplicate");
    expect(promoted.data["duplicate_of"]).toBe(proposalId);
    expect(await intentCount(GOAL_TWO)).toBe(before);
  });
});

describe("a waiting side-quest is not re-created as an open intent (fix 2, RV2-L2)", () => {
  test("create_exploration_intent with its question is answered with the waiting proposal, and nothing is created", async () => {
    const made = await propose(
      "op-waiting-1",
      "Does GET /api/users/carol return carol's address to alice?",
    );
    expect(made.data["status"]).toBe("proposed");
    const waitingId = String(made.data["intent_id"]);
    const before = await intentCount();
    const again = await create(
      "op-waiting-again",
      "Does GET  /api/users/carol return carol's address to alice? ",
    );
    expect(again.isError).toBe(true);
    expect(again.data["reason"]).toBe("duplicate");
    expect(again.data["duplicate_of"]).toBe(waitingId);
    expect(String(again.data["detail"])).toContain(
      "already proposed to the operator as a side-quest",
    );
    expect(await intentCount()).toBe(before);
    // Approved, it is an ordinary intent of the goal, and the guard no longer applies to it.
    await withStore((store) => store.approveIntent(HOST, waitingId));
    const afterApproval = await create(
      "op-waiting-approved",
      "Does GET /api/users/carol return carol's address to alice?",
    );
    expect(afterApproval.isError).toBe(false);
  });
});

describe("the duplicate check ignores the punctuation that ends a question (fix 2, RV2-N1)", () => {
  test("'…to alice?' and '…to alice.' are one question; a declined one does not come back by its last character", async () => {
    const asked = await propose(
      "op-punct-1",
      "Does GET /api/users/dave return dave's phone to alice?",
    );
    expect(asked.data["existing"]).toBe(false);
    const stated = await propose(
      "op-punct-2",
      "Does GET /api/users/dave return dave's phone to alice.",
    );
    expect(stated.data["existing"]).toBe(true);
    expect(stated.data["intent_id"]).toBe(asked.data["intent_id"]);
    await withStore((store) =>
      store.rejectIntent(HOST, {
        operationId: "op-punct-decline",
        intentId: String(asked.data["intent_id"]),
        reason: "Phones belong to another engagement.",
      }),
    );
    const back = await create(
      "op-punct-back",
      "Does GET /api/users/dave return dave's phone to alice!",
    );
    expect(back.isError).toBe(true);
    expect(back.data["duplicate_of"]).toBe(asked.data["intent_id"]);
    // Case inside the question is still kept.
    const other = await propose(
      "op-punct-case",
      "Does GET /api/Users/dave return dave's phone to alice?",
    );
    expect(other.data["existing"]).toBe(false);
  });
});

describe("the Goals list's declined count (fix 2, RV2-N3)", () => {
  test("a proposal declined is counted apart from an open intent rejected", async () => {
    const goalId = "goal-declined-count";
    const round = await withStore((store) =>
      Effect.gen(function* () {
        yield* openStartedGoal(store, HOST, {
          operationId: `op-open-${goalId}`,
          goalId,
          title: "A goal with a declined side-quest and a rejected intent.",
        });
        yield* store.openRound(HOST, {
          goalId,
          roundId: `rnd-${goalId}`,
          budget: 5,
          harnessInstanceId: "pi",
          providerId: "openai",
          modelId: "gpt-5.6-sol",
          harnessSessionId: `ses_rnd-${goalId}`,
        });
        return `rnd-${goalId}`;
      }),
    );
    tokens.set(goalId, await issue(goalId, round));
    const own = await create(
      "op-dc-own",
      "Is the order list paginated?",
      goalId,
    );
    const side = await propose(
      "op-dc-side",
      "Does GET /api/users/erin return erin's phone to alice?",
      { goalId },
    );
    for (const [n, intentId] of [
      [1, own.data["intent_id"]],
      [2, side.data["intent_id"]],
    ] as const)
      await withStore((store) =>
        store.rejectIntent(HOST, {
          operationId: `op-dc-reject-${String(n)}`,
          intentId: String(intentId),
          reason: "Not now.",
        }),
      );
    const goal = await withStore((store) => store.loadGoal(goalId));
    expect(goal?.intentStatus.rejected).toBe(2);
    expect(goal?.proposalsDeclined).toBe(1);
  });
});
