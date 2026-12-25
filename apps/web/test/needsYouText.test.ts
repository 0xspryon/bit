/**
 * The words of the Needs you page (round needsyou, A21), kind by kind: what an item is called,
 * its headline, its lines and where its link goes.
 */
import { describe, expect, test } from "bun:test";

import {
  needsYouLink,
  needsYouText,
  settledWords,
  waitingWords,
} from "../src/lib/needsYouText";
import {
  AGENT_QUESTION,
  APPROVAL,
  CONSTRAINT,
  CRITICAL_MESSAGE,
  CRITICAL_STOP,
  DUPLICATE,
  IMPORTER_QUESTION,
  OUTCOME_UNKNOWN,
  PAUSED,
  PLANNER_QUESTION,
  REPORT_FAILED,
  SIDE_QUEST,
  TRIAGE,
} from "./needsYouFixtures";

const running = { status: "running" } as const;
const lines = (item: Parameters<typeof needsYouText>[0]): readonly string[] =>
  needsYouText(item, running).lines.map((line) =>
    line.label === undefined ? line.text : `${line.label}: ${line.text}`,
  );

describe("an item's words", () => {
  test("a critical message names the worker, and quotes the message whole", () => {
    const text = needsYouText(CRITICAL_MESSAGE, running);
    expect(text.chips).toEqual(["Critical action"]);
    expect(text.agentWaits).toBe(true);
    expect(text.headline).toBe(
      "The goal agent wants to send Worker 2 a message",
    );
    expect(lines(CRITICAL_MESSAGE)).toEqual([
      "Intent: Does the article reader check who owns a draft?",
      "Message: “Stop reading more articles.”",
      "Why: It has read 40 articles.",
    ]);
    expect(text.lines.map((line) => line.whole === true)).toEqual([
      false,
      true,
      false,
    ]);
    expect(needsYouText(CRITICAL_STOP, running).headline).toBe(
      "The goal agent wants to stop Worker 3",
    );
  });

  test("a planner's and an agent's question are whole; an intent's is cut to what it asks", () => {
    const planner = needsYouText(PLANNER_QUESTION, running);
    expect(planner.whole).toBe(true);
    expect(planner.headline).toBe("Will you restart the lab?");
    expect(planner.rest).toBe("It answers 404 to every path.");
    expect(lines(PLANNER_QUESTION)).toEqual([
      "Why it asks: Every open intent needs this host.",
      "Suggested: “Restarted” · “End the goal”",
    ]);
    const agent = needsYouText(AGENT_QUESTION, running);
    expect([agent.whole, agent.agentWaits]).toEqual([true, true]);
    expect(agent.headline).toBe("Which account may I use?");
    expect(agent.rest).toBe("May I create a second one?");
    expect(lines(AGENT_QUESTION)).toEqual(["The goal agent asks in its chat."]);
    expect(lines(IMPORTER_QUESTION)).toEqual([
      "The importer asks in its chat.",
    ]);
    const intent = needsYouText(APPROVAL, running);
    expect(intent.whole).toBe(false);
    expect(intent.headline).toBe("Can a member make themselves organiser?");
    expect(intent.rest).toBe("1. Log in as Bob. 2. Send the change.");
  });

  test("an approval says why it needs one; a side-quest and an ended goal are marked", () => {
    expect(needsYouText(APPROVAL, running).chips).toEqual(["Intent approval"]);
    expect(lines(APPROVAL)).toEqual([
      "Why it needs approval: The goal asks for approval on every new intent.",
    ]);
    expect(needsYouText(SIDE_QUEST, { status: "completed_met" }).chips).toEqual(
      ["Intent approval", "Side-quest", "Goal ended"],
    );
  });

  test("a triage is its claim, with the cause and how many requests; a report its claim and the stored failure", () => {
    expect(needsYouText(TRIAGE, running).headline).toBe(
      "GET /view reflects the host.",
    );
    expect(lines(TRIAGE)).toEqual([
      "Could not be checked: triager failed · 1 cited request",
      "It ended without a verdict.",
    ]);
    expect(needsYouText(REPORT_FAILED, running).headline).toBe(
      "A customer runs script as staff.",
    );
    expect(lines(REPORT_FAILED)).toEqual([
      "Cause: Three runs of the reviewer ended without a verdict.",
    ]);
  });

  test("an unknown outcome and a pause name the attempt, and who stopped it", () => {
    expect(lines(OUTCOME_UNKNOWN)).toEqual([
      "Attempt 2 ended without bit learning the result.",
    ]);
    expect(lines(PAUSED)).toEqual([
      "You stopped it after Attempt 1. It won't start again on its own.",
    ]);
    expect(
      lines({ ...PAUSED, intent: { ...PAUSED.intent, attemptList: [] } }),
    ).toEqual([
      "It stopped before its first attempt. It won't start again on its own.",
    ]);
  });

  test("a constraint says what it covers; a duplicate what it repeats", () => {
    expect(needsYouText(CONSTRAINT, undefined).chips).toEqual(["Constraint"]);
    expect(lines(CONSTRAINT)).toEqual([
      "Covers: POST /api/tickets",
      "Why: Two workers gave up too early.",
    ]);
    expect(needsYouText(DUPLICATE, undefined).chips).toEqual([
      "Duplicate constraint",
    ]);
    expect(lines(DUPLICATE)[0]).toBe("Covers: Whole target");
    expect(lines(DUPLICATE)[1]).toStartWith(
      "Repeats: “Wait five minutes.” · approved ",
    );
  });
});

describe("an item's link", () => {
  const T = "acme-corp";
  test("goes to the intent, the planner's question, the constraints or the chat it is asked in", () => {
    expect(needsYouLink(REPORT_FAILED, T)).toEqual({
      label: "Open the intent",
      place: {
        kind: "intent",
        targetId: T,
        goalId: "goal_1",
        intentId: "int_report",
      },
    });
    expect(needsYouLink(CRITICAL_MESSAGE, T).place).toMatchObject({
      kind: "intent",
      intentId: "int_critical",
    });
    expect(needsYouLink(PLANNER_QUESTION, T)).toEqual({
      label: "Open the planner question",
      place: { kind: "goal", targetId: T, goalId: "goal_1", tab: "overview" },
    });
    expect(needsYouLink(CONSTRAINT, T)).toEqual({
      label: "Open in Constraints",
      place: { kind: "section", targetId: T, section: "constraints" },
    });
    expect(needsYouLink(AGENT_QUESTION, T).place).toEqual({
      kind: "goal",
      targetId: T,
      goalId: "goal_1",
      tab: "chat",
      session: "gas_1",
    });
    expect(needsYouLink(IMPORTER_QUESTION, T).place).toEqual({
      kind: "chat",
      targetId: T,
      sessionId: "ses_import",
    });
  });
});

describe("the times", () => {
  const now = Date.parse("2026-12-25T12:00:00");
  test("how long it waits, and how long ago it was settled", () => {
    expect(waitingWords(now - 20_000, now)).toBe("just now");
    expect(waitingWords(now - 48 * 60_000, now)).toBe("waiting 48 min");
    expect(waitingWords(now - 3 * 3_600_000, now)).toBe("waiting 3 h");
    expect(waitingWords(now - 5 * 86_400_000, now)).toStartWith(
      "waiting since ",
    );
    expect(settledWords(now - 60_000, now)).toBe("1 min ago");
    expect(settledWords(now, now)).toBe("just now");
  });
});
