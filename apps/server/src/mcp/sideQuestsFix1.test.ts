/**
 * Side-quests, F8b fix round 1, over the real planner endpoint: real HTTP, a real SQLite file,
 * the round's own credential.
 *
 * What it pins:
 *
 * - **a declined side-quest is not re-created by another door** (RV-L2) —
 *   `create_exploration_intent` with the question of a side-quest the operator declined is
 *   answered with the decline and its reason, and nothing is created;
 * - **a known question is answered before read-before-build** (RV-L3) — a proposal whose
 *   question the goal already has is answered with that intent though its anchor is unread,
 *   where a new one with the same anchor is refused `unread`;
 * - **a proposal counts against the round's budget** (RV-L3) — proposals and intents share
 *   one limit, and a proposal past it is refused `budget_spent`;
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
      return recorded.observationId;
    }),
  );
  plannerUrl = await runtime.runPromise(
    Effect.map(ControlPlaneEndpoint, (endpoint) => endpoint.plannerMcpUrl),
  );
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
