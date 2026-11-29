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
