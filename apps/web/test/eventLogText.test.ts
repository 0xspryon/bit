/**
 * The Event log's layout rules (A18, round obev): the day line and the burst by cause.
 */
import { describe, expect, test } from "bun:test";

import type { EventCause, EventRowView } from "@bit/contracts";

import {
  aboutShown,
  eventLines,
  kindButtonLabel,
  noEventMatch,
} from "../src/lib/eventLogText";

const NOON = new Date(2026, 11, 21, 12, 0, 0).getTime();

const at = (
  id: string,
  recordedAt: number,
  cause: EventCause,
): EventRowView => ({
  eventId: id,
  sequence: 0,
  kind: "intent.added",
  recordedAt,
  cause,
  about: { goal: null, intent: null, attempt: null, observation: null },
  chips: [],
  pairs: [],
});

const ROUND: EventCause = { kind: "round", roundId: "r1", roundNumber: 1 };

describe("eventLines", () => {
  test("three rows of one cause are a burst; two are not; bit's own rows never are", () => {
    const lines = eventLines(
      [
        at("a", NOON, ROUND),
        at("b", NOON - 1, ROUND),
        at("c", NOON - 2, ROUND),
        at("d", NOON - 3, { kind: "operator" }),
        at("e", NOON - 4, { kind: "operator" }),
        at("f", NOON - 5, { kind: "bit" }),
        at("g", NOON - 6, { kind: "bit" }),
        at("h", NOON - 7, { kind: "bit" }),
      ],
      NOON,
    );
    expect(lines.map((line) => line.burst)).toEqual([
      "first",
      "inner",
      "last",
      "single",
      "single",
      "single",
      "single",
      "single",
    ]);
    expect(lines[0]?.day).toMatch(/^Today · 21 Dec$/u);
    expect(lines.filter((line) => line.day !== undefined)).toHaveLength(1);
  });

  test("a day line cuts a burst", () => {
    const yesterday = NOON - 86_400_000;
    const lines = eventLines(
      [
        at("a", NOON, ROUND),
        at("b", NOON - 1, ROUND),
        at("c", yesterday, ROUND),
        at("d", yesterday - 1, ROUND),
      ],
      NOON,
    );
    expect(lines.map((line) => line.burst)).toEqual([
      "single",
      "single",
      "single",
      "single",
    ]);
    expect(lines[2]?.day).toMatch(/^Yesterday · 20 Dec$/u);
  });
});

test("the Kind button's words and the no-match sentence", () => {
  expect(kindButtonLabel([])).toBe("All kinds");
  expect(kindButtonLabel(["planner", "attempts"])).toBe("Planner, Attempts");
  expect(kindButtonLabel(["planner", "attempts", "facts"])).toBe("3 kinds");
  expect(noEventMatch("refund", ["triage"])).toBe(
    "Nothing in Triage matches “refund”.",
  );
});

describe("aboutShown", () => {
  const about = {
    goal: { goalId: "goal_1", title: "IDOR across customers" },
    intent: { intentId: "int_1", question: "Can B read A's order?" },
    attempt: { attemptId: "att_1", definitionId: "worker" },
    observation: { observationId: "obs_1", sequence: 1 },
  };
  const row = (kind: string, over: Partial<EventRowView["about"]> = {}) =>
    ({
      eventId: "evt_1",
      sequence: 1,
      kind,
      recordedAt: 0,
      cause: { kind: "bit" },
      about: { ...about, ...over },
      chips: [],
      pairs: [],
    }) as EventRowView;
  const names = (shown: ReturnType<typeof aboutShown>) =>
    Object.entries(shown)
      .filter(([, on]) => on)
      .map(([name]) => name);

  test("each kind shows the links the canvas draws for it", () => {
    expect(names(aboutShown(row("observation.recorded")))).toEqual([
      "goal",
      "attempt",
      "observation",
    ]);
    expect(names(aboutShown(row("observation.triage.pending")))).toEqual([
      "goal",
      "observation",
    ]);
    expect(names(aboutShown(row("asset.recorded")))).toEqual(["attempt"]);
    expect(
      names(aboutShown(row("attempt.settled", { observation: null }))),
    ).toEqual(["goal", "intent", "attempt"]);
  });
});
