/**
 * The Event log's rows (A18, round obev): who caused an event, the detail chips per kind,
 * the expanded row's pairs, and that every kind the server writes has a label and a group.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  CHAIN_REFUSED_KIND,
  EVENT_GROUPS,
  EVENT_KIND_LABELS,
  eventCauseWords,
  eventGroupOf,
  eventLabel,
  FALLBACK_RUNS_KIND,
  FALLBACK_SKIPPED_KIND,
} from "@bit/contracts";

import type { StoredEventRow, StoredEventsPage } from "../persistence/store";
import { causeOf, chipsOf, eventRowView, pairsOf } from "./eventLogViews";

const T = "acme";

const event = (over: Partial<StoredEventRow>): StoredEventRow => ({
  eventId: "evt-1",
  sequence: 1,
  kind: "goal.added",
  payload: {},
  callerScope: null,
  intentId: null,
  attemptId: null,
  subjectId: "goal-1",
  recordedAt: 1_000,
  ...over,
});

describe("who caused an event", () => {
  test("each caller scope names its cause; goal/… is the goal agent", () => {
    const cause = (
      callerScope: string | null,
      kind = "intent.added",
      payload: unknown = {},
    ) => causeOf(T, { callerScope, kind, payload });
    expect(cause(`${T}/operator`)).toEqual({ kind: "operator" });
    expect(cause(`${T}/round/rnd-1`)).toEqual({
      kind: "round",
      roundId: "rnd-1",
    });
    expect(cause(`${T}/challenger/rnd-2/review`)).toEqual({
      kind: "round",
      roundId: "rnd-2",
    });
    expect(cause(`${T}/butler/rnd-3`)).toEqual({
      kind: "round",
      roundId: "rnd-3",
    });
    expect(cause(`${T}/goal/goal-1/ses_1`)).toEqual({ kind: "goal_agent" });
    expect(cause(`${T}/import/imp-1`)).toEqual({ kind: "import" });
    expect(cause(`${T}/att_0001`)).toEqual({
      kind: "attempt",
      attemptId: "att_0001",
    });
    expect(cause(`${T}/triage/run-1`)).toEqual({ kind: "bit" });
    expect(cause(null)).toEqual({ kind: "bit" });
    expect(cause("")).toEqual({ kind: "bit" });
  });

  test("a round's own events and an attempt's settling take their cause from the payload", () => {
    expect(
      causeOf(T, {
        callerScope: null,
        kind: "plan.round.started",
        payload: { roundId: "rnd-9" },
      }),
    ).toEqual({ kind: "round", roundId: "rnd-9" });
    expect(
      causeOf(T, {
        callerScope: null,
        kind: "attempt.settled",
        payload: { attemptId: "att-9" },
      }),
    ).toEqual({ kind: "attempt", attemptId: "att-9" });
    // attempt.started stays bit's: bit starts the attempt (review 2).
    expect(
      causeOf(T, {
        callerScope: null,
        kind: "attempt.started",
        payload: { attemptId: "att-9" },
      }),
    ).toEqual({ kind: "bit" });
  });

  test("the cause in words", () => {
    expect(eventCauseWords({ kind: "operator" })).toBe("You");
    expect(
      eventCauseWords({ kind: "round", roundId: "r", roundNumber: 3 }),
    ).toBe("Planner round 3");
    expect(eventCauseWords({ kind: "goal_agent" })).toBe("Goal agent");
    expect(eventCauseWords({ kind: "import" })).toBe("Scope import");
    expect(eventCauseWords({ kind: "bit" })).toBe("bit");
    expect(
      eventCauseWords({
        kind: "attempt",
        attemptId: "att_000123_abcdef",
        definitionId: "idor-worker",
      }),
    ).toContain("idor-worker");
  });
});

describe("the detail chips", () => {
  const none = () => undefined;
  test("review 2's table: budget on a round started, a message's recipient, the triage cause in bit's words", () => {
    expect(chipsOf("plan.round.started", { budget: 4 }, none)).toEqual([
      "budget 4",
    ]);
    expect(
      chipsOf("goal.resumed", { from: "paused", to: "running" }, none),
    ).toEqual(["paused → running"]);
    // Paused by an agent of a round (round savepause1).
    expect(
      chipsOf(
        "goal.paused",
        {
          from: "running",
          to: "paused",
          by: "fallback",
          reason: "The lab expired.",
        },
        none,
      ),
    ).toEqual([
      "running → paused",
      "by the fallback main agent",
      "The lab expired.",
    ]);
    expect(chipsOf("plan.question.asked", {}, none)).toEqual(["to you"]);
    // Who merged what into what (round graphids).
    const merged = {
      merged: ["shop.test:443/x/ex_1", "shop.test:443/x/ex_2"],
      into: "shop.test:443/x/{id}",
    };
    expect(
      chipsOf("surface.merged", { ...merged, by: "butler" }, none),
    ).toEqual(["by the butler", "ex_1, ex_2", "→ /x/{id}"]);
    expect(chipsOf("surface.merged", merged, none)).toEqual([
      "ex_1, ex_2",
      "→ /x/{id}",
    ]);
    expect(
      chipsOf(
        "surface.split",
        { template: "shop.test:443/x/{id}", into: ["shop.test:443/x/me"] },
        none,
      ),
    ).toEqual(["me", "out of /x/{id}"]);
    expect(
      chipsOf(
        "connection.withdrawn",
        { reached: "print room", reason: "It was cached.", wayIn: "rel_1" },
        none,
      ),
    ).toEqual(["print room", "It was cached."]);
    expect(
      [
        { service: "print room", serviceId: "ctx_1", option: "read_only" },
        { service: "print room", serviceId: "ctx_1", option: "full_access" },
        { service: "print room", serviceId: "ctx_1", option: null },
        { service: null, serviceId: null, option: "excluded" },
      ].map((payload) => chipsOf("permission.set", payload, none)),
    ).toEqual([
      // From before `full_access` took its place (round access1).
      ["print room", "Read only"],
      ["print room", "Full access"],
      ["print room", "Follows the target"],
      ["the whole target", "Excluded"],
    ]);
    expect(
      chipsOf(
        "intent.goal_message",
        { attemptId: "att-1", critical: true },
        (id) => (id === "att-1" ? "idor-worker" : undefined),
      ),
    ).toEqual(["to idor-worker", "critical"]);
    expect(
      chipsOf(
        "observation.triage.pending",
        { cause: "proxy_unreachable" },
        none,
      ),
    ).toHaveLength(1);
    expect(
      chipsOf(
        "observation.triage.pending",
        { cause: "proxy_unreachable" },
        none,
      )[0],
    ).not.toBe("proxy_unreachable");
    expect(
      chipsOf("intent.completed", { outcome: "completed_positive" }, none),
    ).toEqual(["positive"]);
    expect(
      chipsOf(
        "scope.entry.added",
        { effect: "in", kind: "host", value: "a.example" },
        none,
      ),
    ).toEqual(["in · host · a.example"]);
    expect(
      chipsOf("observation.triage.started", { citedRequests: 1 }, none),
    ).toEqual(["1 cited request"]);
    // Round intentorder: the order's size and why, a cleared one, and a withdrawal.
    expect(
      chipsOf(
        "plan.order.set",
        { intentIds: ["i-1", "i-2"], reason: "The admin route first." },
        none,
      ),
    ).toEqual(["2 intents", "The admin route first."]);
    expect(
      chipsOf("plan.order.set", { intentIds: [], reason: "All alike." }, none),
    ).toEqual(["cleared", "All alike."]);
    expect(
      chipsOf(
        "intent.closed_by_planner",
        { withdrawn: true, reason: "att-1 answered it." },
        none,
      ),
    ).toEqual(["withdrawn before it started", "att-1 answered it."]);
    expect(
      chipsOf("intent.closed_by_planner", { reason: "att-1 has it." }, none),
    ).toEqual(["att-1 has it."]);
  });

  test("no 'via end_attempt' and nothing for a kind the table leaves out; a long value is cut", () => {
    expect(
      chipsOf("intent.attempt_ended", { via: "end_attempt" }, none),
    ).toEqual([]);
    expect(chipsOf("brief.deleted", { anything: "x" }, none)).toEqual([]);
    const [long] = chipsOf("goal.added", { title: "x".repeat(200) }, none);
    expect(long?.length).toBe(64);
  });

  test("the expanded row is pairs of text, never JSON", () => {
    expect(
      pairsOf({
        a: "one",
        b: 2,
        c: null,
        d: ["x", "y"],
        e: [{}, {}],
        f: { g: 1 },
      }),
    ).toEqual([
      { key: "a", value: "one" },
      { key: "b", value: "2" },
      { key: "c", value: "none" },
      { key: "d", value: "x, y" },
      { key: "e", value: "2 entries" },
      { key: "f", value: "1 fields" },
    ]);
  });
});

describe("a row's links", () => {
  test("the goal comes through the attempt; the observation names its sequence; the round its number", () => {
    const page: StoredEventsPage = {
      events: [],
      total: 0,
      all: 0,
      page: 1,
      pageSize: 50,
      goals: new Map([["goal-1", "IDOR"]]),
      intents: new Map([["intent-1", { question: "Q?", goalId: "goal-1" }]]),
      attempts: new Map([
        [
          "att-1",
          {
            definitionId: "idor-worker",
            intentId: "intent-1",
            goalId: "goal-1",
          },
        ],
      ]),
      observations: new Map([["obs-1", 7]]),
      rounds: new Map([["rnd-1", { goalId: "goal-1", number: 2 }]]),
    };
    const recorded = eventRowView(
      T,
      page,
      event({
        kind: "observation.recorded",
        callerScope: `${T}/att-1`,
        attemptId: "att-1",
        intentId: "intent-1",
        subjectId: "obs-1",
        payload: { outcome: "positive" },
      }),
    );
    expect(recorded.cause).toEqual({
      kind: "attempt",
      attemptId: "att-1",
      definitionId: "idor-worker",
    });
    expect(recorded.about.goal).toEqual({ goalId: "goal-1", title: "IDOR" });
    expect(recorded.about.intent).toEqual({
      intentId: "intent-1",
      question: "Q?",
    });
    expect(recorded.about.attempt).toEqual({
      attemptId: "att-1",
      definitionId: "idor-worker",
    });
    expect(recorded.about.observation).toEqual({
      observationId: "obs-1",
      sequence: 7,
    });
    expect(recorded.chips).toEqual(["positive"]);

    const round = eventRowView(
      T,
      page,
      event({
        kind: "plan.round.started",
        subjectId: "rnd-1",
        payload: { roundId: "rnd-1", budget: 3 },
      }),
    );
    expect(round.cause).toEqual({
      kind: "round",
      roundId: "rnd-1",
      roundNumber: 2,
    });
    expect(round.about.goal?.goalId).toBe("goal-1");
  });
});

/** Every non-test `.ts` file under the server's `src`. */
const sourceFiles = (directory: string): string[] =>
  readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [path] : [];
  });

/** Dotted literals in the stores that are not event kinds (file names are skipped by extension). */
const NOT_KINDS = new Set([
  "asset.enrich",
  "agent.continue",
  "notification.deliver",
  // A goal's column in a query (`needsYouSql`).
  "g.id",
  "goals.id",
  // Columns the YOLO reads name (`inYoloSql`, `unchecked.ts`).
  "intents.goal_id",
  "constraints.goal_id",
  "observations.id",
  "attempts.id",
  "standing.id",
  "intents.id",
  "waits.subject_id",
  "a.id",
]);

/** A dotted literal that names a file, not an event. */
const FILE_NAME = /\.(?:sqlite|json|md|pdf|ts|txt|html|log)$/u;

describe("every kind the server writes", () => {
  test("has a label and a group that is not Other unless it is listed as Other", () => {
    const kinds = new Set<string>();
    // Every event is written from a store, so every dotted literal there counts, whatever its
    // first word: a kind under a new prefix must fail here, not show its raw name in Other.
    const literal = /"([a-z]+(?:\.[a-z_]+)+)"/gu;
    for (const file of sourceFiles(
      join(import.meta.dir, "..", "persistence"),
    )) {
      for (const match of readFileSync(file, "utf8").matchAll(literal)) {
        const kind = match[1] ?? "";
        // The live feed's own `intent.chain`, a file name, a listed non-kind.
        if (
          kind === "intent.chain" ||
          FILE_NAME.test(kind) ||
          NOT_KINDS.has(kind)
        )
          continue;
        kinds.add(kind);
      }
    }
    // Written from a template: `report.${state}` in reportStore.ts.
    kinds.add("report.dismissed");
    kinds.add("report.returned");
    kinds.add("report.accepted");
    // Named in the contracts, for the pages too.
    kinds.add(CHAIN_REFUSED_KIND);
    kinds.add(FALLBACK_RUNS_KIND);
    kinds.add(FALLBACK_SKIPPED_KIND);
    expect(kinds.size).toBeGreaterThan(80);
    const unlabelled = [...kinds].filter(
      (kind) => !(kind in EVENT_KIND_LABELS),
    );
    expect(unlabelled).toEqual([]);
    for (const kind of kinds) {
      expect(eventLabel(kind)).not.toBe(kind);
      expect(EVENT_GROUPS).toContain(eventGroupOf(kind));
    }
  });

  test("a kind without a label shows its raw name and goes to Other", () => {
    expect(eventLabel("brand.new_kind")).toBe("brand.new_kind");
    expect(eventGroupOf("goal.brand_new")).toBe("other");
  });

  test("the groups review 2 lists", () => {
    expect(eventGroupOf("observation.triage.pending")).toBe("triage");
    expect(eventGroupOf("intent.chain.triage_pending")).toBe("triage");
    expect(eventGroupOf("report.submitted")).toBe("findings");
    expect(eventGroupOf("constraint.written")).toBe("facts");
    expect(eventGroupOf("scope.entry.added")).toBe("scope");
    expect(eventGroupOf("plan.round.started")).toBe("planner");
    expect(eventGroupOf("goal.defaults.saved")).toBe("other");
  });
});
