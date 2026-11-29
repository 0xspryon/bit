/**
 * The goal chat's thread (bug-forge C2 fix 1, M1): after a reload, a record no call made —
 * bit's delivery of a critical message on Approve once — is drawn where it was written, not
 * under the turn's footer after everything the agent said.
 */
import { expect, test } from "bun:test";

import type { LiveItem } from "@bit/contracts";

import { buildGoalConversation } from "../src/lib/chat";
import { goalThreadGroups } from "../src/lib/goalChatThread";
import { goalConversationView, replayItem } from "./fakeServer";

const AT = 1_790_000_000_000;
const GOAL = "goal_1";

const record = (body: string, at: number, writeId?: string): LiveItem => ({
  _tag: "item",
  id: `record:${body.slice(0, 8)}`,
  origin: "record",
  sequence: 1,
  kind: "intent.chain",
  at,
  attemptId: null,
  roundId: null,
  goalId: GOAL,
  importId: null,
  headline: "Is the coupon bound to one cart?",
  body,
  tool: null,
  toolName: null,
  input: null,
  output: null,
  callId: null,
  outcome: null,
  ...(writeId === undefined ? {} : { writeId }),
});

test("an approval's delivery sits between the request and what the agent said after it", () => {
  const view = buildGoalConversation({
    goalId: GOAL,
    items: [
      record(
        "Messaged Worker 1 from goal-agent session gs_1, with your approval.",
        AT + 2_000,
      ),
    ],
    conversation: goalConversationView({
      goalId: GOAL,
      source: "harness",
      live: true,
      items: [
        replayItem(0, "turn.operator", "ask for a critical message", {
          goalId: GOAL,
          at: AT,
        }),
        replayItem(1, "turn.reply", "Asked; waiting on you.", {
          goalId: GOAL,
          at: AT + 1_000,
        }),
        replayItem(2, "turn.reply", "It was approved and delivered.", {
          goalId: GOAL,
          at: AT + 3_000,
        }),
      ],
    }),
    narrationFloor: undefined,
    sent: [],
    replayedThrough: 0,
    awaiting: false,
    conversationLive: true,
  });
  const groups = goalThreadGroups(view, false);
  const bodies = groups.flatMap((group) =>
    group.rows.map((row) => row.item.body),
  );
  expect(bodies).toEqual([
    "Asked; waiting on you.",
    "Messaged Worker 1 from goal-agent session gs_1, with your approval.",
    "It was approved and delivered.",
  ]);
});

/*
 * bug-forge C2 fix 2, M1: the goal chat hands the shared builder each row's call, record
 * and result, not the row's item alone. With the item alone, every tool result was gone (a
 * refusal read "unresolved", no tool showed its output) and a record the goal builder had
 * paired with a retried call was paired again, without the results, onto the refused call
 * made first under the same operation id.
 */

const call = (
  index: number,
  toolName: string,
  callId: string,
  input: Record<string, unknown>,
): LiveItem =>
  replayItem(index, "tool.call", "", {
    goalId: GOAL,
    at: AT + index,
    toolName,
    tool: toolName,
    callId,
    input: JSON.stringify(input),
  });

const result = (
  index: number,
  callId: string,
  outcome: "ok" | "failed",
  output: string,
): LiveItem =>
  replayItem(index, "tool.result", "", {
    goalId: GOAL,
    at: AT + index,
    callId,
    outcome,
    output,
  });

const REFUSED_UNREAD = JSON.stringify({
  _tag: "GoalToolRefused",
  reason: "task_unread",
  detail: "Read your task with bit_read_task first. Nothing was written.",
});

const ASK = {
  attempt_id: "att_1",
  operation_id: "msg_1",
  message: "Delete order 3 as alice",
  critical: true,
  why: "it deletes another account order",
};

const threadOf = (
  replay: readonly LiveItem[],
  records: readonly LiveItem[],
  truncated = false,
): ReturnType<typeof goalThreadGroups> =>
  goalThreadGroups(
    buildGoalConversation({
      goalId: GOAL,
      items: [...records],
      conversation: goalConversationView({
        goalId: GOAL,
        source: "harness",
        live: true,
        items: [...replay],
        truncated,
      }),
      narrationFloor: undefined,
      sent: [],
      replayedThrough: 0,
      awaiting: false,
      conversationLive: true,
    }),
    false,
  );

/** Each row as one line: the call's id, the row's write state and its result's outcome. */
const rowLines = (groups: ReturnType<typeof goalThreadGroups>): string[] =>
  groups.flatMap((group) =>
    group.rows.map((row) =>
      [
        row.item.kind,
        (row.proposedBy ?? row.item).callId ?? "-",
        row.write ?? "-",
        row.result?.outcome ?? "no result",
      ].join(" "),
    ),
  );

test("a refused message_worker retried under the same operation id: the record sits on the retry, the refusal stays on the first call", () => {
  const groups = threadOf(
    [
      replayItem(0, "turn.operator", "ask the worker, critically", {
        goalId: GOAL,
        at: AT,
      }),
      call(1, "message_worker", "call_refused", ASK),
      result(2, "call_refused", "failed", REFUSED_UNREAD),
      call(3, "read_task", "call_read", {}),
      result(4, "call_read", "ok", '{"revision":1}'),
      call(5, "message_worker", "call_retry", ASK),
      result(6, "call_retry", "ok", '{"status":"asked"}'),
      replayItem(7, "turn.reply", "Asked; waiting on you.", {
        goalId: GOAL,
        at: AT + 7,
      }),
    ],
    [
      record(
        "Asked you to approve a critical message to a worker: it deletes another account order.",
        AT + 6,
        "msg_1",
      ),
    ],
  );
  expect(rowLines(groups)).toEqual([
    "tool.call call_refused refused failed",
    "tool.call call_read - ok",
    "intent.chain call_retry recorded ok",
    "turn.reply - - no result",
  ]);
});

test("a refused write that is never retried reads refused, with the server's stated failure", () => {
  const groups = threadOf(
    [
      replayItem(0, "turn.operator", "message the worker", {
        goalId: GOAL,
        at: AT,
      }),
      call(1, "message_worker", "call_refused", ASK),
      result(
        2,
        "call_refused",
        "failed",
        JSON.stringify({ _tag: "GoalToolRefused", reason: "not_running" }),
      ),
      replayItem(3, "turn.reply", "The worker is not running.", {
        goalId: GOAL,
        at: AT + 3,
      }),
    ],
    [],
  );
  const row = groups
    .flatMap((group) => group.rows)
    .find((each) => each.item.callId === "call_refused");
  expect(row?.write).toBe("refused");
  expect(row?.result?.output ?? "").toContain("not_running");
});

test("a tool row in the goal chat carries its output", () => {
  const groups = threadOf(
    [
      replayItem(0, "turn.operator", "what is your task?", {
        goalId: GOAL,
        at: AT,
      }),
      call(1, "read_task", "call_read", {}),
      result(2, "call_read", "ok", '{"objective":"Find the coupon bug"}'),
      replayItem(3, "turn.reply", "Finding the coupon bug.", {
        goalId: GOAL,
        at: AT + 3,
      }),
    ],
    [],
  );
  const row = groups
    .flatMap((group) => group.rows)
    .find((each) => each.item.callId === "call_read");
  expect(row?.result?.output ?? "").toBe('{"objective":"Find the coupon bug"}');
});

test("a write the goal builder paired by order stays paired when the replay was cut short", () => {
  // The shared builder pairs only by id over a cut replay; the goal chat's rows were paired
  // by its own builder, and the thread draws that pairing rather than undoing it.
  const groups = threadOf(
    [
      replayItem(0, "turn.operator", "tell the planner to look at coupons", {
        goalId: GOAL,
        at: AT,
      }),
      call(1, "send_planner_note", "call_note", { note: "Look at coupons" }),
      result(2, "call_note", "ok", '{"noteId":"note_1"}'),
    ],
    [
      {
        ...record("Sent the planner a note: Look at coupons", AT + 2),
        kind: "plan.note.sent",
      },
    ],
    true,
  );
  expect(rowLines(groups)).toEqual(["plan.note.sent call_note recorded ok"]);
});
