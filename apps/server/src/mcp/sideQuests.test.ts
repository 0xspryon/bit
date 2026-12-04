/**
 * Side-quests (findings loop F8b) over the real planner endpoint: real HTTP, a real SQLite
 * file, the round's own credential.
 *
 * What it pins:
 *
 * - **proposing** (item 2) — `propose_intent` writes an exploration intent held `proposed`
 *   and marked `side_quest` with its why, whatever the goal's approval setting; an exact
 *   retry replays; reused with other input it is a conflict; a question the goal already has
 *   (proposed, declined, open) is answered with that intent and nothing is written; it is
 *   refused under an ended goal;
 * - **the operator's answer** (item 3) — approve opens it in the proposing goal and keeps the
 *   mark; decline is a rejection from `proposed`, kept with its reason;
 * - **the brief** (items 1 and 4) — the rule beside what the goal reads from a linked goal;
 *   proposed and declined side-quests on one line each, declined with the reason; approved
 *   ones listed with the intents; `list_intents` carries the mark and the reason;
 * - **the goal agent** (item 5) — its task lines say which intents are side-quests.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isDeclinedProposal, isSideQuest } from "@bit/contracts";
import { SIDE_QUEST_RULE } from "@bit/prompts";
import { Effect, Layer, ManagedRuntime, Redacted, Scope } from "effect";

import { goalAgentTask } from "../agent/taskContent";
import {
  buildGoalBriefing,
  renderGoalBriefing,
} from "../briefing/goalBriefing";
import { ControlPlaneEndpoint } from "../http/controlPlane";
import { intentViewsOf } from "../http/intentViews";
import { openStartedGoal } from "../persistence/fixtures";
import { ObservationStore, operatorScope } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { McpCredentials } from "./credentials";
import { PROPOSE_INTENT_DESCRIPTION } from "./plannerTools";
import { McpCallCounter } from "./server";

const directory = mkdtempSync(join(tmpdir(), "bit-side-quests-"));
const databaseFile = join(directory, "hunt.sqlite");

const TARGET = "target-1";
const GOAL = "goal-sq";
const LINKED = "goal-linked";
const ENDED = "goal-ended";
const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET } as const;

const store = Layer.fresh(ObservationStore.layer(databaseFile));
const runtime = ManagedRuntime.make(
  ControlPlaneEndpoint.layer({}).pipe(
    Layer.provideMerge(McpCredentials.layer),
    Layer.provideMerge(McpCallCounter.layer),
    Layer.provideMerge(TargetStores.ofStore(TARGET).pipe(Layer.provide(store))),
    Layer.provideMerge(store),
  ),
);
const grants = Effect.runSync(Scope.make());

const withStore = <A, E>(
  use: (store: ObservationStore["Service"]) => Effect.Effect<A, E>,
): Promise<A> => runtime.runPromise(Effect.flatMap(ObservationStore, use));

let plannerUrl = "";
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
  await withStore((store) =>
    Effect.gen(function* () {
      for (const [goalId, title] of [
        [GOAL, "Each account sees only its own orders."],
        [LINKED, "Coupons are single use."],
        [ENDED, "A goal that ends before it proposes."],
      ] as const)
        yield* openStartedGoal(store, HOST, {
          operationId: `op-open-${goalId}`,
          goalId,
          title,
        });
      for (const [goalId, roundId] of [
        [GOAL, "rnd-sq"],
        [ENDED, "rnd-ended"],
      ] as const)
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
  plannerUrl = await runtime.runPromise(
    Effect.map(ControlPlaneEndpoint, (endpoint) => endpoint.plannerMcpUrl),
  );
  tokens.set(GOAL, await issue(GOAL, "rnd-sq"));
  tokens.set(ENDED, await issue(ENDED, "rnd-ended"));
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

const call = async (
  name: string,
  args: Record<string, unknown>,
  goalId: string = GOAL,
): Promise<Answer> => {
  const response = await fetch(plannerUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
      authorization: `Bearer ${tokens.get(goalId) ?? ""}`,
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

/** A side-quest proposal; the target has no surface tree, so `nodes` is empty. */
const propose = (
  operationId: string,
  question: string,
  why = "Coupons are another goal's objective, but the reuse looked exploitable here.",
  goalId: string = GOAL,
) =>
  call(
    "propose_intent",
    { operation_id: operationId, question, why, nodes: [] },
    goalId,
  );

const intentOf = (intentId: string) =>
  withStore((store) => store.intent(intentId));

const intentCount = () =>
  withStore((store) => store.intentsForGoal(GOAL)).then(
    (intents) => intents.length,
  );

const briefingText = () =>
  withStore((store) =>
    buildGoalBriefing(GOAL).pipe(
      Effect.provideService(ObservationStore, store),
      Effect.map((prepared) => prepared.rendered),
    ),
  );

/* ── Tests ────────────────────────────────────────────────────────────────── */

describe("propose_intent (item 2)", () => {
  test("its description tells the planner what a side-quest is and that a known question is answered, not duplicated", () => {
    expect(PROPOSE_INTENT_DESCRIPTION).toContain("OUTSIDE this goal's");
    expect(PROPOSE_INTENT_DESCRIPTION).toContain("existing: true");
  });

  test("a proposal is an exploration intent held proposed and marked side_quest with its why, though the goal asks no approval", async () => {
    const answer = await propose(
      "op-sq-1",
      "Can a coupon be redeemed twice from two tabs?",
    );
    expect(answer.isError).toBe(false);
    expect(answer.data["status"]).toBe("proposed");
    expect(answer.data["existing"]).toBe(false);
    expect(answer.data["intents_added"]).toBe(1);
    const stored = await intentOf(String(answer.data["intent_id"]));
    expect(stored?.status).toBe("proposed");
    expect(stored?.kind).toBe("exploration");
    expect(stored?.promotion?.approvalBy).toBe("side_quest");
    expect(stored?.promotion?.approvalReason).toBe(
      "Coupons are another goal's objective, but the reuse looked exploitable here.",
    );
    expect(stored === undefined ? false : isSideQuest(stored)).toBe(true);
    // No worker claims it: a run of a proposed intent is refused by the store.
    expect(stored?.claimedByAttemptId).toBeNull();
  });

  test("the same operation id answers the same receipt; reused with another question it is a conflict", async () => {
    const first = await propose(
      "op-sq-1",
      "Can a coupon be redeemed twice from two tabs?",
    );
    expect(first.isError).toBe(false);
    expect(first.data["replayed"]).toBe(true);
    expect(first.data["intents_added"]).toBe(1);
    const conflict = await propose("op-sq-1", "Something else entirely?");
    expect(conflict.isError).toBe(true);
    expect(conflict.data["reason"]).toBe("conflict");
  });

  test("a question already proposed is answered with that intent — case, spacing and trailing punctuation aside — and nothing is written or spent", async () => {
    const before = await intentCount();
    const again = await propose(
      "op-sq-2",
      "  can a COUPON be redeemed twice   from two tabs ",
    );
    expect(again.isError).toBe(false);
    expect(again.data["existing"]).toBe(true);
    expect(again.data["status"]).toBe("proposed");
    expect(again.data["question"]).toBe(
      "Can a coupon be redeemed twice from two tabs?",
    );
    expect(again.data["intents_added"]).toBe(1);
    expect(await intentCount()).toBe(before);
    // A retry of the answered operation answers the same.
    const retry = await propose(
      "op-sq-2",
      "  can a COUPON be redeemed twice   from two tabs ",
    );
    expect(retry.data["existing"]).toBe(true);
    expect(retry.data["replayed"]).toBe(true);
  });

  test("a question the goal has as an open intent of its own is answered with it, not proposed", async () => {
    const own = await call("create_exploration_intent", {
      operation_id: "op-own-1",
      question: "Does GET /orders/{id} return another account's order?",
      anchor_observation_ids: [],
      nodes: [],
    });
    expect(own.isError).toBe(false);
    const proposal = await propose(
      "op-sq-3",
      "Does GET /orders/{id} return another account's order",
    );
    expect(proposal.data["existing"]).toBe(true);
    expect(proposal.data["intent_id"]).toBe(own.data["intent_id"]);
    expect(proposal.data["status"]).toBe("open");
  });

  test("a goal that has ended refuses a proposal, and nothing is written", async () => {
    await withStore((store) =>
      store.endGoal(HOST, {
        operationId: "op-end",
        goalId: ENDED,
        status: "ended",
        endedBy: "operator",
        reason: "",
      }),
    );
    const refused = await propose(
      "op-ended-1",
      "Is the admin panel reachable?",
      "Outside the goal.",
      ENDED,
    );
    expect(refused.isError).toBe(true);
    expect(refused.data["reason"]).toBe("goal_ended");
    expect(
      await withStore((store) => store.intentsForGoal(ENDED)),
    ).toHaveLength(0);
  });
});

/** Made by the tests below and read again by the history test after them. */
let declinedId = "";
let ownRejectedId = "";

describe("the operator's answer (item 3)", () => {
  test("decline is a rejection from proposed, with its reason; a proposal of that question again is answered with the declined one and its reason", async () => {
    const made = await propose(
      "op-sq-4",
      "Does the gift-card balance endpoint leak other balances?",
    );
    const intentId = String(made.data["intent_id"]);
    declinedId = intentId;
    await withStore((store) =>
      store.rejectIntent(HOST, {
        operationId: "op-decline-4",
        intentId,
        reason: "Gift cards belong to the payments team, not this engagement.",
      }),
    );
    const stored = await intentOf(intentId);
    expect(stored?.status).toBe("rejected");
    expect(stored?.rejection?.from).toBe("proposed");
    expect(stored === undefined ? false : isDeclinedProposal(stored)).toBe(
      true,
    );
    const again = await propose(
      "op-sq-5",
      "Does the gift-card balance endpoint leak other balances?",
    );
    expect(again.data["existing"]).toBe(true);
    expect(again.data["status"]).toBe("rejected");
    expect(again.data["rejection_reason"]).toBe(
      "Gift cards belong to the payments team, not this engagement.",
    );
  });

  test("approve opens it in the proposing goal and it keeps its side-quest mark", async () => {
    const made = await propose(
      "op-sq-6",
      "Can the coupon endpoint be called without a session?",
    );
    const intentId = String(made.data["intent_id"]);
    await withStore((store) => store.approveIntent(HOST, intentId));
    const stored = await intentOf(intentId);
    expect(stored?.status).toBe("open");
    expect(stored?.goalId).toBe(GOAL);
    expect(stored?.promotion?.approvalBy).toBe("side_quest");
  });

  test("an open intent rejected later is not a declined proposal", async () => {
    const own = await call("create_exploration_intent", {
      operation_id: "op-own-2",
      question: "Is the order export rate limited?",
      anchor_observation_ids: [],
      nodes: [],
    });
    const intentId = String(own.data["intent_id"]);
    ownRejectedId = intentId;
    await withStore((store) =>
      store.rejectIntent(HOST, {
        operationId: "op-reject-own-2",
        intentId,
        reason: "Load testing is out of scope here.",
      }),
    );
    const stored = await intentOf(intentId);
    expect(stored?.rejection?.from).toBe("open");
    expect(stored === undefined ? true : isDeclinedProposal(stored)).toBe(
      false,
    );
  });
});

describe("the Intents tab's history (item 3)", () => {
  test("it says the planner proposed it as a side-quest and you declined it; an open one rejected stays Rejected", async () => {
    const views = await withStore((store) =>
      Effect.flatMap(
        Effect.all([store.intent(declinedId), store.intent(ownRejectedId)]),
        (stored) =>
          intentViewsOf(
            store,
            stored.filter((each) => each !== undefined),
          ),
      ),
    );
    const history = (id: string) =>
      views
        .find((view) => view.intentId === id)
        ?.history.map((line) => `${line.who}: ${line.text}`);
    expect(history(declinedId)).toEqual([
      "planner: Proposed it as a side-quest.",
      "you: Declined it: Gift cards belong to the payments team, not this engagement.",
    ]);
    expect(history(ownRejectedId)).toEqual([
      "planner: Promoted it.",
      "you: Rejected it: Load testing is out of scope here.",
    ]);
  });
});

describe("the brief (items 1 and 4)", () => {
  test("proposed and declined side-quests are one line each under Side-quests, declined with its reason; an approved one is an ordinary intent", async () => {
    const text = await briefingText();
    const section = text.slice(text.indexOf("## Side-quests ("));
    const lines = section
      .slice(
        0,
        section.indexOf("\n## ", 5) === -1
          ? undefined
          : section.indexOf("\n## ", 5),
      )
      .split("\n")
      .filter((line) => line.startsWith("- "));
    expect(lines).toEqual([
      expect.stringMatching(
        /^- int_\w+ · proposed, waiting for the operator · Can a coupon be redeemed twice from two tabs\?$/u,
      ),
      expect.stringMatching(
        /^- int_\w+ · declined: Gift cards belong to the payments team, not this engagement\. · Does the gift-card balance endpoint leak other balances\?$/u,
      ),
    ]);
    // Listed once: not among the intents too.
    const intents = text.slice(
      text.indexOf("## Intents already under this goal"),
      text.indexOf("## Side-quests ("),
    );
    expect(intents).not.toContain("Can a coupon be redeemed twice");
    expect(intents).not.toContain("gift-card balance");
    // The approved one is an ordinary intent.
    expect(intents).toContain(
      "Can the coupon endpoint be called without a session?",
    );
    expect(section).not.toContain(
      "Can the coupon endpoint be called without a session?",
    );
  });

  test("the rule is beside the observations only while the goal reads another goal", async () => {
    expect(await briefingText()).not.toContain(SIDE_QUEST_RULE);
    await withStore((store) => store.linkGoalRead(TARGET, GOAL, LINKED));
    try {
      const text = await briefingText();
      const observations = text.slice(text.indexOf("## Observations ("));
      expect(observations).toContain(SIDE_QUEST_RULE);
    } finally {
      await withStore((store) => store.unlinkGoalRead(TARGET, GOAL, LINKED));
    }
  });

  test("list_intents marks each side-quest with its why and a declined one with its reason", async () => {
    const listed = await call("list_intents", { include_finished: true });
    const intents = listed.data["intents"] as Array<Record<string, unknown>>;
    const byQuestion = (start: string) =>
      intents.find((each) => String(each["question"]).startsWith(start));
    expect(byQuestion("Can a coupon be redeemed")?.["side_quest_why"]).toBe(
      "Coupons are another goal's objective, but the reuse looked exploitable here.",
    );
    expect(byQuestion("Does the gift-card")?.["declined_reason"]).toBe(
      "Gift cards belong to the payments team, not this engagement.",
    );
    expect(byQuestion("Is the order export")).not.toHaveProperty(
      "declined_reason",
    );
    expect(byQuestion("Does GET /orders")).not.toHaveProperty("side_quest_why");
  });

  test("a fitted briefing lists the side-quests its intents list keeps and counts the rest with the read that lists them", async () => {
    const prepared = await withStore((store) =>
      buildGoalBriefing(GOAL).pipe(
        Effect.provideService(ObservationStore, store),
      ),
    );
    const sideQuests = prepared.briefing.intents.filter(
      (intent) => intent.sideQuest !== undefined && intent.status !== "open",
    );
    expect(sideQuests).toHaveLength(2);
    const text = renderGoalBriefing({
      ...prepared.briefing,
      listed: {
        observationIds: [],
        questionAddresses: [],
        intentIds: [sideQuests[0]?.intentId ?? ""],
      },
    });
    expect(text).toContain("## Side-quests (2; 1 listed here)");
    expect(text).toContain(
      "… 1 more side-quest is not listed here, so that this task reaches you in one piece: list_intents(include_finished: true)",
    );
  });
});

describe("the goal agent (item 5)", () => {
  test("its task's intent lines say which are side-quests waiting for the operator and which were declined", async () => {
    const task = await withStore((store) =>
      goalAgentTask(store, { goalId: GOAL, targetName: "shop" }),
    );
    const lines = (task.task as { graph: { intents: readonly string[] } }).graph
      .intents;
    expect(
      lines.find((line) => line.includes("redeemed twice from two tabs")),
    ).toContain("· proposed side-quest ·");
    expect(lines.find((line) => line.includes("gift-card"))).toContain(
      "· declined side-quest ·",
    );
    expect(lines.find((line) => line.includes("without a session"))).toContain(
      "· open ·",
    );
  });
});
