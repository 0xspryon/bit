/**
 * The planner channels at the harness boundary (goal-loop slice 4b): planner questions and
 * planner notes, called over MCP with each role's own credential at its own endpoint.
 *
 * What is asserted is the authority, on the toolkit **served**: each new tool is listed for
 * its role only, a call naming another role's tool reaches nothing, and the store's refusals
 * reach the agent as results it can act on — a note this round did not take, another goal's
 * note, a note already resolved, a disposition while notes wait, the question limit and a
 * duplicate question.
 *
 * The tests run in order and share one file: the round's set and the counts build up.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { builtInGoalSettings } from "@bit/contracts";
import {
  Context,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Redacted,
  Scope,
} from "effect";

import { buildGoalBriefing } from "../briefing/goalBriefing";
import { roundChainOf } from "../persistence/chainStore";
import { ObservationStore, operatorScope } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { McpCredentials } from "./credentials";
import { McpCallCounter } from "./server";
import { ControlPlaneEndpoint } from "../http/controlPlane";
import { openStartedGoal } from "../persistence/fixtures";

const directory = mkdtempSync(join(tmpdir(), "bit-planner-channels-"));
const databaseFile = join(directory, "hunt.sqlite");

const TARGET = "target-1";
const GOAL = "goal-a";
const OTHER_GOAL = "goal-b";
const ROUND = "rnd-a1";
const HOST = { callerScope: operatorScope(TARGET), targetId: TARGET } as const;
const goalWriter = (goalId: string) => ({
  _tag: "goal" as const,
  callerScope: `${TARGET}/goal/${goalId}`,
  targetId: TARGET,
  goalId,
});

class Seeded extends Context.Service<
  Seeded,
  {
    readonly roundToken: string;
    readonly challengerToken: string;
    readonly goalToken: string;
    readonly beforeNote: string;
    readonly midRoundNote: string;
    readonly otherGoalNote: string;
    readonly intentId: string;
    readonly otherIntentId: string;
  }
>()("test/ChannelsSeeded") {
  static readonly layer = Layer.effect(
    Seeded,
    Effect.gen(function* () {
      const store = yield* ObservationStore;
      const credentials = yield* McpCredentials;
      for (const goalId of [GOAL, OTHER_GOAL]) {
        yield* openStartedGoal(store, HOST, {
          operationId: `op-open-${goalId}`,
          goalId,
          title: `The goal ${goalId}.`,
        });
      }
      const intent = yield* store.addIntent(HOST, {
        operationId: "op-intent-a",
        goalId: GOAL,
        intentId: "int-a",
        question: "Does the export route trust the account header?",
        anchorObservationIds: [],
        addressesDimension: null,
      });
      const otherIntent = yield* store.addIntent(HOST, {
        operationId: "op-intent-b",
        goalId: OTHER_GOAL,
        intentId: "int-b",
        question: "Something else entirely?",
        anchorObservationIds: [],
        addressesDimension: null,
      });
      // Note #1 is waiting when the round opens, so the round takes it.
      const before = yield* store.sendNote(goalWriter(GOAL), {
        operationId: "op-note-1",
        text: "Test whether the export route takes the account from the header.",
        intentIds: [],
      });
      const other = yield* store.sendNote(goalWriter(OTHER_GOAL), {
        operationId: "op-note-b1",
        text: "Another goal's idea.",
        intentIds: [],
      });
      const opened = yield* store.openRound(HOST, {
        goalId: GOAL,
        roundId: ROUND,
        budget: 3,
        harnessInstanceId: null,
        providerId: null,
        modelId: null,
        harnessSessionId: null,
        notes: [before.noteId],
        chain: {
          plannerChain: [
            {
              definitionId: "challenger",
              brief: "Narrow it.",
              pill: { harness: "claude-code", model: "m", thinking: null },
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
            pill: { harness: "claude-code", model: "m", thinking: null },
          },
        },
      });
      // Note #2 is sent while the round runs: it waits for the next round.
      const mid = yield* store.sendNote(goalWriter(GOAL), {
        operationId: "op-note-2",
        text: "Also try the admin page with the account in the body.",
        intentIds: [],
      });
      yield* store.startStage(ROUND, 1, {
        harnessSessionId: "ses_challenger",
        instanceId: "claude-code",
        providerId: "p",
        modelId: "m",
        thinking: null,
        message: "the stage's message",
        givenDrafts: 0,
        givenSuggestions: 0,
      });
      const challenger = yield* credentials.issue({
        _tag: "challenger",
        targetId: TARGET,
        goalId: GOAL,
        roundId: ROUND,
        stage: 1,
        roundFence: opened.writeFence,
      });
      const round = yield* credentials.issue({
        _tag: "round",
        targetId: TARGET,
        goalId: GOAL,
        roundId: ROUND,
        roundFence: opened.writeFence,
      });
      const goal = yield* credentials.issueWithoutExpiry({
        _tag: "goal",
        targetId: TARGET,
        goalId: GOAL,
        goalSessionId: GOAL,
      });
      return Seeded.of({
        roundToken: Redacted.value(round.token),
        challengerToken: Redacted.value(challenger.token),
        goalToken: Redacted.value(goal.token),
        beforeNote: before.noteId,
        midRoundNote: mid.noteId,
        otherGoalNote: other.noteId,
        intentId: intent.intentId,
        otherIntentId: otherIntent.intentId,
      });
    }),
  );
}

const testLayer = Layer.mergeAll(
  ControlPlaneEndpoint.layer({}),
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

let urls = { planner: "", challenger: "", goal: "", butler: "" };
let seeded: Seeded["Service"];

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* () {
      const endpoint = yield* ControlPlaneEndpoint;
      urls = {
        planner: endpoint.plannerMcpUrl,
        challenger: endpoint.challengerMcpUrl,
        goal: endpoint.goalMcpUrl,
        butler: endpoint.butlerMcpUrl,
      };
      seeded = yield* Seeded;
    }),
  );
});

afterAll(async () => {
  await runtime.dispose();
  rmSync(directory, { recursive: true, force: true });
});

let nextId = 1;
const PROTOCOL_VERSION = "2026-07-28";

const rpc = async (
  url: string,
  method: string,
  params: Record<string, unknown>,
  bearer: string,
) => {
  const name = method === "tools/call" ? params["name"] : undefined;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(typeof name === "string" ? { "mcp-name": name } : {}),
      authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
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
    body: text.startsWith("{")
      ? (JSON.parse(text) as Record<string, unknown>)
      : null,
  };
};

/** One tool call's answer: whether it was refused, its data, and its text. */
const call = async (
  url: string,
  bearer: string,
  name: string,
  args: Record<string, unknown>,
) => {
  const response = await rpc(
    url,
    "tools/call",
    { name, arguments: args },
    bearer,
  );
  const result = response.body?.["result"] as
    | {
        content?: Array<{ text?: string }>;
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
      }
    | undefined;
  const text = result?.content?.[0]?.text ?? "";
  return {
    reached: response.body?.["error"] === undefined && result !== undefined,
    isError: result?.isError === true,
    data:
      result?.structuredContent ??
      (text.startsWith("{")
        ? (JSON.parse(text) as Record<string, unknown>)
        : {}),
    text,
  };
};

const toolNames = async (url: string, bearer: string) => {
  const response = await rpc(url, "tools/list", {}, bearer);
  const tools = (
    response.body?.["result"] as { tools?: Array<{ name: string }> } | undefined
  )?.tools;
  return (tools ?? []).map((tool) => tool.name);
};

const main = (name: string, args: Record<string, unknown>) =>
  call(urls.planner, seeded.roundToken, name, args);
const goalAgent = (name: string, args: Record<string, unknown>) =>
  call(urls.goal, seeded.goalToken, name, args);

const read = <A>(
  body: (store: ObservationStore["Service"]) => Effect.Effect<A, unknown>,
): Promise<A> =>
  runtime.runPromise(
    Effect.flatMap(ObservationStore, body).pipe(Effect.orDie) as Effect.Effect<
      A,
      never,
      ObservationStore
    >,
  );

describe("each channel tool is granted to its role only", () => {
  test("a challenger is offered neither ask_operator nor resolve_planner_note, and cannot reach them", async () => {
    const names = await toolNames(urls.challenger, seeded.challengerToken);
    expect(names).not.toContain("ask_operator");
    expect(names).not.toContain("resolve_planner_note");
    expect(names).not.toContain("send_planner_note");
    for (const [name, args] of [
      [
        "ask_operator",
        { operation_id: "op-c1", question: "Sneaky?", why: "To test." },
      ],
      [
        "resolve_planner_note",
        {
          operation_id: "op-c2",
          note_id: seeded.beforeNote,
          outcome: "declined",
          reason: "A challenger may not.",
        },
      ],
    ] as const) {
      const answer = await call(
        urls.challenger,
        seeded.challengerToken,
        name,
        args,
      );
      expect(answer.reached && !answer.isError).toBe(false);
    }
    const notes = await read((store) => store.plannerNotes(GOAL));
    expect(notes.map((note) => note.state)).toEqual(["waiting", "waiting"]);
    expect(await read((store) => store.plannerQuestions(GOAL))).toEqual([]);
  });

  test("the main agent is not offered send_planner_note and cannot reach it; the goal agent is not offered the main agent's two", async () => {
    expect(await toolNames(urls.planner, seeded.roundToken)).not.toContain(
      "send_planner_note",
    );
    const sneak = await main("send_planner_note", {
      operation_id: "op-m1",
      text: "A planner writing its own note.",
    });
    expect(sneak.reached && !sneak.isError).toBe(false);
    expect(await read((store) => store.plannerNotes(GOAL))).toHaveLength(2);
    const goalNames = await toolNames(urls.goal, seeded.goalToken);
    expect(goalNames).toContain("send_planner_note");
    expect(goalNames).toContain("answer_planner_question");
    expect(goalNames).not.toContain("resolve_planner_note");
    expect(goalNames).not.toContain("ask_operator");
    // Each credential is refused at another role's endpoint before any tool.
    expect(
      (await rpc(urls.goal, "tools/list", {}, seeded.roundToken)).status,
    ).toBe(401);
    expect(
      (await rpc(urls.planner, "tools/list", {}, seeded.goalToken)).status,
    ).toBe(401);
  });
});

describe("a round's notes are the set it took when it started", () => {
  test("the round took note #1 and not note #2, which was sent while it ran", async () => {
    const notes = await read((store) => store.roundNotes(ROUND));
    expect(notes.map((note) => [note.number, note.state])).toEqual([
      [1, "waiting"],
    ]);
  });

  test("resolve_planner_note refuses a note sent after the round started", async () => {
    const answer = await main("resolve_planner_note", {
      operation_id: "op-r-mid",
      note_id: seeded.midRoundNote,
      outcome: "declined",
      reason: "Not this round's.",
    });
    expect(answer.isError).toBe(true);
    expect(answer.data["reason"]).toBe("note_not_in_round");
    expect(String(answer.data["detail"])).toContain("waits for the next round");
  });

  test("resolve_planner_note refuses another goal's note", async () => {
    const answer = await main("resolve_planner_note", {
      operation_id: "op-r-other",
      note_id: seeded.otherGoalNote,
      outcome: "declined",
      reason: "Not ours.",
    });
    expect(answer.isError).toBe(true);
    expect(answer.data["reason"]).toBe("unknown_note");
  });

  test("record_round_disposition is refused while a note the round took is unresolved, naming it", async () => {
    const answer = await main("record_round_disposition", {
      disposition: "waiting",
      rationale: "Nothing to add yet.",
    });
    expect(answer.isError).toBe(true);
    expect(answer.data["reason"]).toBe("notes_unresolved");
    expect(String(answer.data["detail"])).toContain("note #1");
    expect(String(answer.data["detail"])).toContain(seeded.beforeNote);
    const round = await read((store) => store.loadRound(ROUND));
    expect(round?.disposition).toBeNull();
  });

  test("adopting names at least one intent of this goal; declining needs a reason", async () => {
    const none = await main("resolve_planner_note", {
      operation_id: "op-r-none",
      note_id: seeded.beforeNote,
      outcome: "adopted",
      reason: "",
    });
    expect(none.data["reason"]).toBe("invalid");
    const foreign = await main("resolve_planner_note", {
      operation_id: "op-r-foreign",
      note_id: seeded.beforeNote,
      outcome: "adopted",
      reason: "",
      intent_ids: [seeded.otherIntentId],
    });
    expect(foreign.data["reason"]).toBe("invalid");
    const blank = await main("resolve_planner_note", {
      operation_id: "op-r-blank",
      note_id: seeded.beforeNote,
      outcome: "declined",
      reason: "   ",
    });
    expect(blank.data["reason"]).toBe("invalid");
    const notes = await read((store) => store.roundNotes(ROUND));
    expect(notes[0]?.state).toBe("waiting");
  });

  test("an adoption naming this goal's intent resolves it, and a second resolve is refused", async () => {
    const adopted = await main("resolve_planner_note", {
      operation_id: "op-r-ok",
      note_id: seeded.beforeNote,
      outcome: "adopted",
      reason: "Became the export-route intent.",
      intent_ids: [seeded.intentId],
    });
    expect(adopted.isError).toBe(false);
    expect(adopted.data).toMatchObject({
      number: 1,
      outcome: "adopted",
      unresolved_notes: [],
    });
    const again = await main("resolve_planner_note", {
      operation_id: "op-r-again",
      note_id: seeded.beforeNote,
      outcome: "declined",
      reason: "Changed my mind.",
    });
    expect(again.data["reason"]).toBe("note_resolved");
    const notes = await read((store) => store.plannerNotes(GOAL));
    const first = notes.find((note) => note.number === 1);
    expect(first?.state).toBe("adopted");
    expect(first?.resolution).toMatchObject({
      outcome: "adopted",
      intentIds: [seeded.intentId],
      roundId: ROUND,
      roundNumber: 1,
    });
    // Note #2 still waits: the next round takes it.
    expect(notes.find((note) => note.number === 2)?.state).toBe("waiting");
  });
});

describe("the channel tools' lists accept null, and say so once", () => {
  test("ask_operator, resolve_planner_note and send_planner_note name null once per list", async () => {
    const schemas = async (url: string, bearer: string) => {
      const response = await rpc(url, "tools/list", {}, bearer);
      return (
        (
          response.body?.["result"] as
            | {
                tools?: Array<{
                  name: string;
                  inputSchema: {
                    properties: Record<string, { anyOf?: unknown[] }>;
                  };
                }>;
              }
            | undefined
        )?.tools ?? []
      );
    };
    const planner = await schemas(urls.planner, seeded.roundToken);
    const goal = await schemas(urls.goal, seeded.goalToken);
    const nulls = (
      tools: Awaited<ReturnType<typeof schemas>>,
      tool: string,
      field: string,
    ) =>
      (
        tools.find((each) => each.name === tool)?.inputSchema.properties[field]
          ?.anyOf ?? []
      ).filter((branch) => JSON.stringify(branch) === '{"type":"null"}').length;
    expect(nulls(planner, "ask_operator", "suggested_answers")).toBe(1);
    expect(nulls(planner, "ask_operator", "intent_ids")).toBe(1);
    expect(nulls(planner, "resolve_planner_note", "intent_ids")).toBe(1);
    expect(nulls(goal, "send_planner_note", "intent_ids")).toBe(1);
  });
});

describe("planner questions", () => {
  test("ask_operator records a question that holds nothing back", async () => {
    const asked = await main("ask_operator", {
      operation_id: "op-q1",
      question: "Is account B a test account that workers may change?",
      suggested_answers: ["Test account", "Real customer"],
      why: "Two drafts would change its invoices.",
      intent_ids: [seeded.intentId],
    });
    expect(asked.isError).toBe(false);
    expect(asked.data).toMatchObject({
      number: 1,
      asked_this_round: 1,
      questions_remaining: 1,
    });
    const goal = await read((store) => store.loadGoal(GOAL));
    expect(goal?.openPlannerQuestions).toBe(1);
    expect(goal?.attention.reasons).toContain("planner_questions");
  });

  test("a duplicate of an open question is refused, naming it", async () => {
    const answer = await main("ask_operator", {
      operation_id: "op-q-dup",
      question: "  is ACCOUNT b a test account, that workers may change ",
      why: "Again.",
    });
    expect(answer.data["reason"]).toBe("duplicate_question");
    expect(String(answer.data["detail"])).toContain("#1");
  });

  test("a third question in one round is refused", async () => {
    // null for both lists is accepted, as a model often sends it (slice 4b nits).
    const second = await main("ask_operator", {
      operation_id: "op-q2",
      question: "Are the v1 routes in scope?",
      why: "One draft targets v1.",
      suggested_answers: null,
      intent_ids: null,
    });
    expect(second.isError).toBe(false);
    expect(second.data["asked_this_round"]).toBe(2);
    const third = await main("ask_operator", {
      operation_id: "op-q3",
      question: "And the admin console?",
      why: "Curiosity.",
    });
    expect(third.data["reason"]).toBe("question_limit");
    expect(await read((store) => store.plannerQuestions(GOAL))).toHaveLength(2);
  });

  test("the goal agent records an answer once; the briefing lists it as settled and the other as open", async () => {
    const questions = await read((store) => store.plannerQuestions(GOAL));
    const first = questions.find((question) => question.number === 1);
    const unknown = await goalAgent("answer_planner_question", {
      operation_id: "op-a0",
      question_id: "pq_nope",
      answer: "Whatever.",
    });
    expect(unknown.data["reason"]).toBe("unknown_question");
    const answered = await goalAgent("answer_planner_question", {
      operation_id: "op-a1",
      question_id: first?.questionId,
      answer: "Test account: workers may change it.",
    });
    expect(answered.isError).toBe(false);
    const twice = await goalAgent("answer_planner_question", {
      operation_id: "op-a2",
      question_id: first?.questionId,
      answer: "Changed.",
    });
    expect(twice.data["reason"]).toBe("question_not_open");
    const briefing = await read((store) =>
      buildGoalBriefing(GOAL).pipe(
        Effect.provideService(ObservationStore, store),
      ),
    );
    expect(briefing.rendered).toContain("## Questions to the operator (2)");
    expect(briefing.rendered).toContain(
      "1. Answered — Is account B a test account that workers may change? → Test account: workers may change it.",
    );
    expect(briefing.rendered).toContain(
      "2. Open, do not ask again — Are the v1 routes in scope?",
    );
    // Note #1 is adopted, so only #2 is listed, with its id and the resolve rule.
    expect(briefing.rendered).toContain("## Notes from the operator (1)");
    expect(briefing.rendered).toContain(
      `Note #2 (note_id: ${seeded.midRoundNote}) · waiting`,
    );
    expect(briefing.rendered).not.toContain(seeded.beforeNote);
    expect(briefing.rendered).toContain(
      "Resolve every note with resolve_planner_note",
    );
  });

  test("Reopen keeps the earlier answer and opens the question again", async () => {
    const questions = await read((store) => store.plannerQuestions(GOAL));
    const first = questions.find((question) => question.number === 1);
    await read((store) =>
      store.reopenQuestion({
        targetId: TARGET,
        goalId: GOAL,
        questionId: first?.questionId ?? "",
        callerScope: operatorScope(TARGET),
      }),
    );
    const after = (await read((store) => store.plannerQuestions(GOAL))).find(
      (question) => question.number === 1,
    );
    expect(after?.state).toBe("open");
    expect(after?.answer).toBeNull();
    expect(after?.earlierAnswers.map((answer) => answer.answer)).toEqual([
      "Test account: workers may change it.",
    ]);
  });
});

describe("a retry after Reopen (fix 1, M3)", () => {
  test("the old operation id is refused as a conflict and records nothing; a new one answers", async () => {
    const questions = await read((store) => store.plannerQuestions(GOAL));
    const first = questions.find((question) => question.number === 1);
    expect(first?.state).toBe("open");
    const retry = await goalAgent("answer_planner_question", {
      operation_id: "op-a1",
      question_id: first?.questionId,
      answer: "Test account: workers may change it.",
    });
    expect(retry.isError).toBe(true);
    expect(retry.data["reason"]).toBe("conflict");
    expect(String(retry.data["detail"])).toContain("reopened");
    expect(String(retry.data["detail"])).toContain("NEW operation_id");
    const still = (await read((store) => store.plannerQuestions(GOAL))).find(
      (question) => question.number === 1,
    );
    expect(still?.state).toBe("open");
    expect(still?.answer).toBeNull();
    const fresh = await goalAgent("answer_planner_question", {
      operation_id: "op-a1-again",
      question_id: first?.questionId,
      answer: "Test account, confirmed again.",
    });
    expect(fresh.isError).toBe(false);
    expect(fresh.data).toMatchObject({ state: "answered", replayed: false });
    // And that one replays truthfully while it is still the current answer.
    const replay = await goalAgent("answer_planner_question", {
      operation_id: "op-a1-again",
      question_id: first?.questionId,
      answer: "Test account, confirmed again.",
    });
    expect(replay.data).toMatchObject({ state: "answered", replayed: true });
    // The first operation, replayed now that the question was answered again, says so
    // rather than that it is open again (slice 4b L5).
    const stale = await goalAgent("answer_planner_question", {
      operation_id: "op-a1",
      question_id: first?.questionId,
      answer: "Test account: workers may change it.",
    });
    expect(stale.data["reason"]).toBe("conflict");
    expect(String(stale.data["detail"])).toContain("answered again");
    expect(String(stale.data["detail"])).not.toContain("open again");
  });

  test("a replayed resolve reports the note's state as the row holds it", async () => {
    const replay = await main("resolve_planner_note", {
      operation_id: "op-r-ok",
      note_id: seeded.beforeNote,
      outcome: "adopted",
      reason: "Became the export-route intent.",
      intent_ids: [seeded.intentId],
    });
    expect(replay.data).toMatchObject({ outcome: "adopted", replayed: true });
  });
});

describe("Dismiss on a planner question (round uata, UAT item 4)", () => {
  const dismiss = (goalId: string, questionId: string) =>
    read((store) =>
      Effect.result(
        store.dismissQuestion({
          targetId: TARGET,
          goalId,
          questionId,
          callerScope: operatorScope(TARGET),
        }),
      ),
    );
  const second = async () =>
    (await read((store) => store.plannerQuestions(GOAL))).find(
      (question) => question.number === 2,
    );

  test("an unknown question, another goal's and one already answered are refused, and nothing changes", async () => {
    const open = await second();
    expect(open?.state).toBe("open");
    const unknown = await dismiss(GOAL, "pq_nope");
    expect(unknown._tag).toBe("Failure");
    expect(JSON.stringify(unknown)).toContain("unknown_question");
    // Another goal's id with this goal's question: the same refusal, never a write.
    const foreign = await dismiss(OTHER_GOAL, open?.questionId ?? "");
    expect(JSON.stringify(foreign)).toContain("unknown_question");
    const answered = (await read((store) => store.plannerQuestions(GOAL))).find(
      (question) => question.number === 1,
    );
    expect(answered?.state).toBe("answered");
    const settled = await dismiss(GOAL, answered?.questionId ?? "");
    expect(JSON.stringify(settled)).toContain("question_not_open");
    expect((await second())?.state).toBe("open");
    const goal = await read((store) => store.loadGoal(GOAL));
    expect(goal?.openPlannerQuestions).toBe(1);
    expect(goal?.attention.reasons).toContain("planner_questions");
  });

  test("an open one is withdrawn with no answer recorded: the goal no longer needs attention for it, and the briefing lists it as dismissed, not to be asked again", async () => {
    const open = await second();
    const done = await dismiss(GOAL, open?.questionId ?? "");
    expect(done._tag).toBe("Success");
    const after = await second();
    expect(after?.state).toBe("withdrawn");
    expect(after?.answer).toBeNull();
    const goal = await read((store) => store.loadGoal(GOAL));
    expect(goal?.openPlannerQuestions).toBe(0);
    expect(goal?.attention.reasons).not.toContain("planner_questions");
    const briefing = await read((store) =>
      buildGoalBriefing(GOAL).pipe(
        Effect.provideService(ObservationStore, store),
      ),
    );
    expect(briefing.rendered).toContain("## Questions to the operator (2)");
    expect(briefing.rendered).toContain(
      "2. Dismissed by the operator, do not ask again — Are the v1 routes in scope?",
    );
    expect(briefing.rendered).not.toContain(
      "Open, do not ask again — Are the v1 routes in scope?",
    );
  });

  test("a dismissed question takes no answer and no second dismissal, and each refusal says it was dismissed", async () => {
    const dismissed = await second();
    const answer = await goalAgent("answer_planner_question", {
      operation_id: "op-a-dismissed",
      question_id: dismissed?.questionId,
      answer: "Yes, in scope.",
    });
    expect(answer.data["reason"]).toBe("question_not_open");
    expect(String(answer.data["detail"])).toContain("dismissed");
    const again = await dismiss(GOAL, dismissed?.questionId ?? "");
    expect(JSON.stringify(again)).toContain("question_not_open");
    expect(JSON.stringify(again)).toContain("already dismissed");
    expect((await second())?.answer).toBeNull();
  });
});

describe("a note sent while a round runs", () => {
  test("send_planner_note answers waiting, its number, and the running round it will not reach", async () => {
    const sent = await goalAgent("send_planner_note", {
      operation_id: "op-note-3",
      text: "Check whether a deleted account can still export.",
    });
    expect(sent.isError).toBe(false);
    expect(sent.data).toMatchObject({
      number: 3,
      state: "waiting",
      running_round_number: 1,
      replayed: false,
    });
    const replay = await goalAgent("send_planner_note", {
      operation_id: "op-note-3",
      text: "Check whether a deleted account can still export.",
    });
    expect(replay.data).toMatchObject({ number: 3, replayed: true });
    expect(await read((store) => store.roundNotes(ROUND))).toHaveLength(1);
  });

  test("intent_ids may be null, as a model often sends it (fix 1, seen live on haiku)", async () => {
    const sent = await goalAgent("send_planner_note", {
      operation_id: "op-note-null",
      text: "One more idea, with no intents named.",
      intent_ids: null,
    });
    expect(sent.isError).toBe(false);
    expect(sent.data).toMatchObject({ number: 4, state: "waiting" });
  });

  test("with every note it took resolved, the round's disposition is recorded", async () => {
    const answer = await main("record_round_disposition", {
      disposition: "waiting",
      rationale: "Waiting for the export intent to run.",
    });
    expect(answer.isError).toBe(false);
    expect(answer.data["disposition"]).toBe("waiting");
  });
});

/* ── The butler's two channel tools (surface tree ST3b-1) ────────────────────── */

/**
 * A round's butler resolves the **housekeeping** notes and leaves the direction notes to the
 * main agent. Both write under the round's own note set and its own question limit, each
 * with its own credential at its own endpoint: what one resolved the other finds resolved,
 * and what one left the round still cannot conclude over.
 */
describe("the butler's channel tools (surface tree ST3b-1)", () => {
  const BUTLER_ROUND = "rnd-b1";
  let butlerToken = "";
  let mainToken = "";
  let housekeeping = "";
  let direction = "";
  let lateNote = "";
  const grants = Effect.runSync(Scope.make());

  const butler = (name: string, args: Record<string, unknown>) =>
    call(urls.butler, butlerToken, name, args);
  const itsMain = (name: string, args: Record<string, unknown>) =>
    call(urls.planner, mainToken, name, args);

  beforeAll(async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* ObservationStore;
        const credentials = yield* McpCredentials;
        // OTHER_GOAL's first note is a direction ("Another goal's idea."); this one is
        // housekeeping. Both wait when the round opens, so the round takes both.
        const kept = yield* store.plannerNotes(OTHER_GOAL);
        direction = kept.find((note) => note.number === 1)?.noteId ?? "";
        const sent = yield* store.sendNote(goalWriter(OTHER_GOAL), {
          operationId: "op-note-b2",
          text: "Tell the worker on int-b to use account B, not account A.",
          intentIds: [],
        });
        housekeeping = sent.noteId;
        const opened = yield* store.openRound(HOST, {
          goalId: OTHER_GOAL,
          roundId: BUTLER_ROUND,
          budget: 3,
          harnessInstanceId: null,
          providerId: null,
          modelId: null,
          harnessSessionId: null,
          notes: [direction, housekeeping],
          chain: roundChainOf(builtInGoalSettings()),
        });
        const late = yield* store.sendNote(goalWriter(OTHER_GOAL), {
          operationId: "op-note-b3",
          text: "Sent while the round runs.",
          intentIds: [],
        });
        lateNote = late.noteId;
        const butlerGrant = yield* credentials.issue({
          _tag: "butler",
          targetId: TARGET,
          goalId: OTHER_GOAL,
          roundId: BUTLER_ROUND,
          roundFence: opened.writeFence,
        });
        const roundGrant = yield* credentials.issue({
          _tag: "round",
          targetId: TARGET,
          goalId: OTHER_GOAL,
          roundId: BUTLER_ROUND,
          roundFence: opened.writeFence,
        });
        butlerToken = Redacted.value(butlerGrant.token);
        mainToken = Redacted.value(roundGrant.token);
      }).pipe(Scope.provide(grants)),
    );
  });

  afterAll(async () => {
    await Effect.runPromise(Scope.close(grants, Exit.void));
  });

  test("it is offered resolve_planner_note, and neither ask_operator nor the goal agent's channel writes", async () => {
    const names = await toolNames(urls.butler, butlerToken);
    expect(names).toContain("resolve_planner_note");
    // The main agent's alone since fix round 1 (review 1, L1).
    expect(names).not.toContain("ask_operator");
    expect(names).not.toContain("send_planner_note");
    expect(names).not.toContain("answer_planner_question");
    expect(names).not.toContain("record_round_disposition");
  });

  test("its tool descriptions say which notes are its own: housekeeping resolved, direction left for the main agent", async () => {
    const listed = await rpc(urls.butler, "tools/list", {}, butlerToken);
    const tools = (
      listed.body?.["result"] as
        { tools?: Array<{ name: string; description?: string }> } | undefined
    )?.tools;
    const resolve = tools?.find((tool) => tool.name === "resolve_planner_note");
    const description = (resolve?.description ?? "").toLowerCase();
    expect(description).toContain("housekeeping");
    expect(description).toContain("leave every other note unresolved");
    expect(description).toContain("main\nagent");
  });

  test("a note sent after the round opened and another goal's note are refused, as they are for the main agent", async () => {
    const late = await butler("resolve_planner_note", {
      operation_id: "op-b-late",
      note_id: lateNote,
      outcome: "declined",
      reason: "Not this round's.",
    });
    expect(late.data["reason"]).toBe("note_not_in_round");
    const foreign = await butler("resolve_planner_note", {
      operation_id: "op-b-foreign",
      note_id: seeded.midRoundNote,
      outcome: "declined",
      reason: "Another goal's.",
    });
    expect(foreign.isError).toBe(true);
    const notes = await read((store) => store.plannerNotes(GOAL));
    expect(
      notes.find((note) => note.noteId === seeded.midRoundNote)?.state,
    ).toBe("waiting");
  });

  test("it resolves the housekeeping note, naming the intent whose worker it acted on; the note reads done, the butler's (ST3c, item 17); the direction note is left, and the answer says so", async () => {
    const adopted = await butler("resolve_planner_note", {
      operation_id: "op-b-housekeeping",
      note_id: housekeeping,
      outcome: "adopted",
      reason: "Steered the worker on int-b to account B.",
      intent_ids: [seeded.otherIntentId],
    });
    expect(adopted.isError).toBe(false);
    expect(adopted.data).toMatchObject({
      number: 2,
      outcome: "adopted",
      // The direction note, by its number: still the round's to resolve.
      unresolved_notes: [1],
    });
    const notes = await read((store) => store.plannerNotes(OTHER_GOAL));
    // Who acted, in the record: the butler's adoption is stored `done`, never the main
    // agent's `adopted` (ST3c, item 17); the event says so too.
    expect(notes.find((note) => note.number === 2)).toMatchObject({
      state: "done",
      resolution: {
        outcome: "done",
        intentIds: [seeded.otherIntentId],
        roundId: BUTLER_ROUND,
      },
    });
    const resolvedEvent = (() => {
      const file = new Database(databaseFile, { readonly: true });
      const row = file
        .query<{ payload: string }, [string]>(
          "SELECT payload FROM events WHERE kind = 'plan.note.resolved' AND subject_id = ?",
        )
        .get(housekeeping);
      file.close();
      return JSON.parse(row?.payload ?? "null") as unknown;
    })();
    expect(resolvedEvent).toMatchObject({ outcome: "done", by: "butler" });
    expect(notes.find((note) => note.number === 1)?.state).toBe("waiting");
    // An exact retry replays; nothing is resolved twice.
    const retried = await butler("resolve_planner_note", {
      operation_id: "op-b-housekeeping",
      note_id: housekeeping,
      outcome: "adopted",
      reason: "Steered the worker on int-b to account B.",
      intent_ids: [seeded.otherIntentId],
    });
    // The replay answers what was asked, `adopted`, as the first call did.
    expect(retried.data).toMatchObject({
      number: 2,
      outcome: "adopted",
      replayed: true,
    });
  });

  test("the main agent finds the butler's note resolved, cannot conclude over the direction note the butler left, and concludes once it has resolved that one", async () => {
    const again = await itsMain("resolve_planner_note", {
      operation_id: "op-m-housekeeping",
      note_id: housekeeping,
      outcome: "declined",
      reason: "Already done.",
    });
    expect(again.data["reason"]).toBe("note_resolved");
    const early = await itsMain("record_round_disposition", {
      disposition: "waiting",
      rationale: "Nothing to add yet.",
    });
    expect(early.data["reason"]).toBe("notes_unresolved");
    expect(String(early.data["detail"])).toContain("note #1");
    expect(String(early.data["detail"])).not.toContain("note #2");
    const resolved = await itsMain("resolve_planner_note", {
      operation_id: "op-m-direction",
      note_id: direction,
      outcome: "declined",
      reason: "Out of this goal's objective.",
    });
    expect(resolved.isError).toBe(false);
    expect(resolved.data).toMatchObject({ number: 1, unresolved_notes: [] });
  });

  test("it asks the operator nothing: ask_operator at its endpoint is no tool of its, nothing is asked, and the round's two questions are all the main agent's (review 1, L1)", async () => {
    const called = await rpc(
      urls.butler,
      "tools/call",
      {
        name: "ask_operator",
        arguments: {
          operation_id: "op-b-q1",
          question: "Is account B a test account the worker may change?",
          why: "A note says to move the worker onto it.",
          suggested_answers: ["Yes", "No"],
          intent_ids: [seeded.otherIntentId],
        },
      },
      butlerToken,
    );
    // Answered as any name outside its list is: the registry's "not found", with the
    // credential accepted (200) — not the sentence a retired tool of the main agent gets.
    expect(called.status).toBe(200);
    expect(JSON.stringify(called.body)).toContain(
      "Tool 'ask_operator' not found",
    );
    const asked = () => {
      const file = new Database(databaseFile, { readonly: true });
      const rows = file
        .query<{ stage: number; caller_scope: string }, [string]>(
          "SELECT stage, caller_scope FROM planner_questions WHERE round_id = ? ORDER BY number",
        )
        .all(BUTLER_ROUND);
      file.close();
      return rows.map((row) => [row.stage, row.caller_scope]);
    };
    expect(asked()).toEqual([]);
    // Both of the round's questions are still the main agent's to ask.
    const first = await itsMain("ask_operator", {
      operation_id: "op-m-q1",
      question: "Is account B a test account the worker may change?",
      why: "A note says to move the worker onto it.",
    });
    expect(first.data).toMatchObject({
      asked_this_round: 1,
      questions_remaining: 1,
    });
    const second = await itsMain("ask_operator", {
      operation_id: "op-m-q2",
      question: "Are the v2 routes in scope for this goal?",
      why: "One draft targets v2.",
    });
    expect(second.data).toMatchObject({
      asked_this_round: 2,
      questions_remaining: 0,
    });
    expect(asked()).toEqual([
      [1, `${TARGET}/round/${BUTLER_ROUND}`],
      [1, `${TARGET}/round/${BUTLER_ROUND}`],
    ]);
  });

  test("a challenger's and a worker's credential reach neither tool on the butler's endpoint", async () => {
    const listed = await rpc(
      urls.butler,
      "tools/list",
      {},
      seeded.challengerToken,
    );
    expect(listed.status).toBe(401);
    const called = await rpc(
      urls.butler,
      "tools/call",
      {
        name: "resolve_planner_note",
        arguments: {
          operation_id: "op-c-b",
          note_id: lateNote,
          outcome: "declined",
          reason: "x",
        },
      },
      seeded.goalToken,
    );
    expect(called.status).toBe(401);
  });
});
