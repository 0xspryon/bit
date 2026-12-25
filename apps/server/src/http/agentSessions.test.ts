/**
 * The Agent sessions union's decisions, against plain data.
 *
 * The route test (`browserApi.test.ts`) runs the whole thing over real rows but cannot make
 * this process *hold* a goal conversation — its goal service is `GoalConversations.unavailable`
 * — so the one state only a held conversation can produce is asserted here: a goal that is
 * live, and what it says about its model.
 */
import { describe, expect, test } from "bun:test";

import { PI_CHECKS_CONFINED_AT } from "@bit/prompts";

import {
  activeGroup,
  attemptOutcome,
  dayFormatter,
  dayIn,
  pageAgentSessions,
  unionAgentSessions,
  type AgentSessionSources,
  type AgentSessionsPageQuery,
} from "./agentSessions";

/** A start before Follow-ups H confined Pi's checks, and one after (Follow-ups L). */
const BEFORE_H = PI_CHECKS_CONFINED_AT - 60_000;
const AFTER_H = PI_CHECKS_CONFINED_AT + 60_000;

const GOAL = {
  goalId: "goal_1",
  goalName: "Billing auth",
  harnessSessionId: "ses_goal_1",
  harnessInstanceId: "claude-code",
  model: null,
  openedAt: 100,
};

const sources = (over: Partial<AgentSessionSources>): AgentSessionSources => ({
  goals: [],
  goalLive: () => undefined,
  importers: [],
  workers: { sessions: [], total: 0 },
  ...over,
});

describe("a goal conversation", () => {
  test("held by this process is live, and the registry is where its model comes from", () => {
    const [row] = unionAgentSessions(
      sources({
        goals: [GOAL],
        goalLive: () => ({
          sessionId: "ses_goal_1",
          model: "anthropic/claude-sonnet-5",
        }),
      }),
    ).rows;
    expect(row).toMatchObject({
      kind: "goal",
      state: "live",
      model: "anthropic/claude-sonnet-5",
    });
  });

  test("not held is 'dormant', and is never 'ended'; a row with no model reads null, not a guess", () => {
    const [row] = unionAgentSessions(sources({ goals: [GOAL] })).rows;
    expect(row).toMatchObject({ state: "dormant", model: null });
  });

  test("a dormant goal shows the model its row recorded", () => {
    const [row] = unionAgentSessions(
      sources({ goals: [{ ...GOAL, model: "anthropic/claude-sonnet-5" }] }),
    ).rows;
    expect(row).toMatchObject({
      state: "dormant",
      model: "anthropic/claude-sonnet-5",
    });
  });

  test("how a conversation not held ended is its goal's: completed completed it, ended stopped it, an open goal's did not end (A7 U8b review)", () => {
    const rows = unionAgentSessions(
      sources({
        goals: (
          [
            "completed_met",
            "completed_not_met",
            "ended",
            "running",
            "paused",
            undefined,
          ] as const
        ).map((goalStatus, index) => ({
          ...GOAL,
          goalId: `g${String(index)}`,
          ...(goalStatus === undefined ? {} : { goalStatus }),
        })),
      }),
    ).rows;
    expect(rows.map((r) => [r.state, r.outcome, r.resumable])).toEqual([
      // A message to an ended goal is refused (`goal_not_active`).
      ["dormant", "completed", false],
      ["dormant", "completed", false],
      ["dormant", "stopped", false],
      // Not held — a restart, or a turn it cut short — and a message carries it on.
      ["dormant", null, true],
      ["dormant", null, true],
      ["dormant", null, true],
    ]);
  });

  test("a goal that needs the operator puts its conversation under Needs you, live or not", () => {
    const rows = unionAgentSessions(
      sources({
        goals: [
          { ...GOAL, goalId: "g-quiet", attention: { needed: false } },
          { ...GOAL, goalId: "g-needs", attention: { needed: true } },
        ],
      }),
    ).rows;
    const byId = Object.fromEntries(rows.map((row) => [row.subjectId, row]));
    expect(byId["g-quiet"]?.waiting).toBeNull();
    expect(byId["g-needs"]?.waiting).toBe("Needs you");
  });

  test("a live goal conversation has no outcome and nothing to carry on", () => {
    const [row] = unionAgentSessions(
      sources({
        goals: [{ ...GOAL, goalStatus: "running" }],
        goalLive: () => ({ sessionId: "ses_goal_1", model: "x/y" }),
      }),
    ).rows;
    expect(row).toMatchObject({ outcome: null, resumable: false });
  });

  test("a held session that is not the one the index names is not reported live for that row", () => {
    const [row] = unionAgentSessions(
      sources({
        goals: [GOAL],
        goalLive: () => ({ sessionId: "ses_other", model: "x/y" }),
      }),
    ).rows;
    // Not the registry's model — that is another session's — and the row recorded none.
    expect(row).toMatchObject({ state: "dormant", model: null });
  });
});

describe("an importer session", () => {
  const importer = {
    harnessSessionId: "ses_i",
    harnessInstanceId: "pi-z",
    model: "openai/gpt-5.6-sol",
    openedAt: 1,
    latestImportId: "imp_1",
    held: false,
    endedAt: null,
    endedReason: null,
    entriesIn: 1,
    entriesOut: 2,
    assets: 3,
  } as const;

  test("waits on the operator while held, with its newest run's question, and never once let go (A7-Q)", () => {
    const asked: string[] = [];
    const rows = unionAgentSessions(
      sources({
        importers: [
          { ...importer, held: true, latestImportId: "imp_live" },
          { ...importer, held: false, latestImportId: "imp_gone" },
        ],
        waiting: (subject) => {
          asked.push(
            subject._tag === "import" ? subject.importId : subject._tag,
          );
          return "2 questions — Hosts";
        },
      }),
    ).rows;
    expect(rows.map((row) => row.waiting)).toEqual([
      "2 questions — Hosts",
      null,
    ]);
    expect(asked).toEqual(["imp_live"]);
    const page = pageAgentSessions(
      { rows, workersOmitted: 0 },
      {
        tab: "active",
        needsYou: false,
        agent: undefined,
        q: "",
        page: 1,
        pageSize: 25,
        timeZone: "UTC",
      },
    );
    expect(page.counts.needsYou).toBe(1);
    expect(page.sessions[0]?.group).toBe("needs_you");
  });

  test("a held session is live even beside an earlier ending", () => {
    const [row] = unionAgentSessions(
      sources({
        importers: [
          { ...importer, held: true, endedAt: 5, endedReason: "shutdown" },
        ],
      }),
    ).rows;
    expect(row).toMatchObject({ state: "live", detail: null });
  });

  test("three states: the operator's end is ended; anything else this server does not hold is dormant", () => {
    const rows = unionAgentSessions(
      sources({
        importers: [
          { ...importer, openedAt: 4, endedAt: 5, endedReason: "operator" },
          { ...importer, openedAt: 3, latestImportId: "imp_2" },
          {
            ...importer,
            openedAt: 2,
            latestImportId: "imp_3",
            endedAt: 5,
            endedReason: "shutdown",
          },
          // An ending recorded before `0027` named no reason, and a message reopens it.
          { ...importer, openedAt: 1, latestImportId: "imp_4", endedAt: 5 },
        ],
      }),
    ).rows;
    expect(rows.map((r) => [r.state, r.detail])).toEqual([
      ["ended", "operator"],
      ["dormant", null],
      ["dormant", "shutdown"],
      ["dormant", null],
    ]);
  });
});

describe("a final status as an outcome", () => {
  test("uncertain is unknown, not failed; settled and succeeded completed; interrupted stopped", () => {
    expect(
      ["succeeded", "settled", "interrupted", "failed", "uncertain"].map(
        attemptOutcome,
      ),
    ).toEqual(["completed", "completed", "stopped", "failed", "unknown"]);
  });
});

describe("a worker session", () => {
  const attempt = (id: string, status: string) => ({
    attemptId: id,
    question: "q?",
    harnessSessionId: `ses_${id}`,
    harnessInstanceId: null,
    model: "a/b",
    status,
    startedAt: 1,
  });

  test("only a running attempt is live; uncertain is ended, with the word beside it", () => {
    const rows = unionAgentSessions(
      sources({
        workers: {
          sessions: [attempt("a", "running"), attempt("b", "uncertain")],
          total: 2,
        },
      }),
    ).rows;
    expect(rows.map((r) => [r.subjectId, r.state, r.detail])).toEqual([
      ["a", "live", "running"],
      ["b", "ended", "uncertain"],
    ]);
  });

  test("reports how many the bound hid", () => {
    expect(
      unionAgentSessions(
        sources({
          workers: { sessions: [attempt("a", "running")], total: 250 },
        }),
      ).workersOmitted,
    ).toBe(249);
  });
});

/* ── A7 U8b: outcomes, activity, groups and pages ─────────────────────────── */

const IMPORTER = {
  harnessSessionId: "ses_i",
  harnessInstanceId: "pi-z",
  model: "openai/gpt-5.6-sol",
  openedAt: 1,
  latestImportId: "imp_1",
  held: false,
  endedAt: null,
  endedReason: null,
  entriesIn: 1,
  entriesOut: 0,
  assets: 0,
} as const;

const ATTEMPT = (id: string, status: string, startedAt = 1) => ({
  attemptId: id,
  question: `Question ${id}?`,
  harnessSessionId: `ses_${id}`,
  harnessInstanceId: null,
  model: "a/b",
  status,
  startedAt,
  endedAt: status === "running" ? null : startedAt + 1,
});

describe("how a session that is not running ended (A7 E5)", () => {
  test("an importer: a refused prompt or failed open is failed and resumable; your end is stopped, or empty with nothing written; a shutdown did not end it", () => {
    const rows = unionAgentSessions(
      sources({
        importers: [
          {
            ...IMPORTER,
            latestImportId: "a",
            endedAt: 5,
            endedReason: "open_failed",
          },
          {
            ...IMPORTER,
            latestImportId: "b",
            entriesIn: 0,
            endedAt: 5,
            endedReason: "operator",
          },
          {
            ...IMPORTER,
            latestImportId: "c",
            endedAt: 5,
            endedReason: "operator",
          },
          {
            ...IMPORTER,
            latestImportId: "d",
            endedAt: 5,
            endedReason: "shutdown",
          },
          { ...IMPORTER, latestImportId: "e", held: true },
        ],
      }),
    ).rows;
    expect(
      rows.map((r) => [r.subjectId, r.state, r.outcome, r.resumable]),
    ).toEqual([
      ["a", "dormant", "failed", true],
      ["b", "ended", "empty", false],
      ["c", "ended", "stopped", false],
      // Let go by a shutdown: not ended, no outcome, and a message carries it on.
      ["d", "dormant", null, true],
      // Live: nothing to carry on.
      ["e", "live", null, false],
    ]);
  });

  test("an importer not held that wrote nothing, with no reason or a shutdown, is not ended (A7 U8b review)", () => {
    const rows = unionAgentSessions(
      sources({
        importers: [
          { ...IMPORTER, latestImportId: "a", entriesIn: 0 },
          {
            ...IMPORTER,
            latestImportId: "b",
            entriesIn: 0,
            endedAt: 5,
            endedReason: "shutdown",
          },
        ],
      }),
    ).rows;
    expect(
      rows.map((r) => [r.subjectId, r.state, r.outcome, r.resumable]),
    ).toEqual([
      ["a", "dormant", null, true],
      ["b", "dormant", null, true],
    ]);
  });

  test("an importer the send would refuse is not resumable: its agent is not defined, or its harness is not run", () => {
    const rows = unionAgentSessions(
      sources({
        importers: [
          { ...IMPORTER, latestImportId: "agent", agentDefined: false },
          {
            ...IMPORTER,
            latestImportId: "gone",
            harnessInstanceId: "old-harness",
          },
          {
            ...IMPORTER,
            latestImportId: "failed-gone",
            harnessInstanceId: "old-harness",
            endedAt: 5,
            endedReason: "refused",
          },
          // Recorded before instances were: the default is asked, as the send does.
          { ...IMPORTER, latestImportId: "none", harnessInstanceId: null },
          { ...IMPORTER, latestImportId: "ok" },
        ],
        instanceRun: (id) => id === "pi-z",
      }),
    ).rows;
    expect(rows.map((r) => [r.subjectId, r.resumable])).toEqual([
      ["agent", false],
      ["gone", false],
      ["failed-gone", false],
      ["none", true],
      ["ok", true],
    ]);
  });

  test("a worker: succeeded, interrupted, failed and uncertain", () => {
    const rows = unionAgentSessions(
      sources({
        workers: {
          sessions: ["succeeded", "interrupted", "failed", "uncertain"].map(
            (status) => ATTEMPT(status, status),
          ),
          total: 4,
        },
      }),
    ).rows;
    // Uncertain is nobody knowing, not a failure (A7 U8b review).
    expect(rows.map((r) => [r.outcome, r.resumable])).toEqual([
      ["completed", false],
      ["stopped", false],
      ["failed", false],
      ["unknown", false],
    ]);
  });

  test("a planner: its latest round says; a lineage that never ran a round is empty", () => {
    const round = (status: string) => ({
      roundId: `r_${status}`,
      status,
      harnessInstanceId: "pi-z",
      model: "openai/gpt-5.5",
      startedAt: 10,
      endedAt: status === "running" ? null : 20,
      disposition: status === "settled" ? "actionable" : null,
    });
    const rows = unionAgentSessions(
      sources({
        planners: [
          {
            goalId: "g1",
            goalName: "Map auth",
            harnessSessionId: "p1",
            createdAt: 1,
            round: round("running"),
          },
          {
            goalId: "g2",
            goalName: "Map auth",
            harnessSessionId: "p2",
            createdAt: 1,
            round: round("settled"),
          },
          {
            goalId: "g3",
            goalName: "Map auth",
            harnessSessionId: "p3",
            createdAt: 1,
            round: null,
          },
          // An uncertain round that recorded a plan: the status, not the plan, is how it
          // ended (A7 U8b review: it read "Failed · proposed intents").
          {
            goalId: "g4",
            goalName: "Map auth",
            harnessSessionId: "p4",
            createdAt: 1,
            round: { ...round("uncertain"), disposition: "proposed_intents" },
          },
          {
            goalId: "g5",
            goalName: "Map auth",
            harnessSessionId: "p5",
            createdAt: 1,
            round: { ...round("interrupted"), disposition: "proposed_intents" },
          },
        ],
      }),
    ).rows;
    expect(
      rows.map((r) => [r.kind, r.state, r.outcome, r.detail, r.lastActivityAt]),
    ).toEqual([
      ["planner", "live", null, "running", 10],
      ["planner", "dormant", "completed", "actionable", 20],
      ["planner", "dormant", "empty", null, 1],
      ["planner", "dormant", "unknown", "uncertain", 20],
      ["planner", "dormant", "stopped", "interrupted", 20],
    ]);
    expect(rows[0]?.surface).toEqual({
      section: "goals",
      place: "Plan",
      gone: false,
    });
  });
});

describe("what a session is doing (A7 E1)", () => {
  test("is read from the narration summaries, the newest of an importer's import ids", () => {
    const [row] = unionAgentSessions(
      sources({
        importers: [{ ...IMPORTER, held: true, importIds: ["imp_0", "imp_1"] }],
        activity: (subject) =>
          subject._tag === "import"
            ? {
                running: subject.importId === "imp_1",
                calls: 3,
                lastTool: "Bash",
                subagent: null,
                text: null,
                failure: null,
                at: subject.importId === "imp_1" ? 50 : 40,
              }
            : undefined,
      }),
    ).rows;
    expect(row?.activity).toMatchObject({ running: true, at: 50 });
    expect(row?.lastActivityAt).toBe(50);
  });

  test("a live row's group: waiting first, then a turn in flight; an attempt with nothing narrated runs, a held conversation idles", () => {
    const base = unionAgentSessions(
      sources({
        importers: [{ ...IMPORTER, held: true }],
        workers: { sessions: [ATTEMPT("w", "running")], total: 1 },
      }),
    ).rows;
    const [importer, worker] = base;
    if (importer === undefined || worker === undefined) throw new Error("rows");
    expect(activeGroup(importer)).toBe("idle");
    expect(activeGroup(worker)).toBe("running");
    expect(
      activeGroup({
        ...importer,
        activity: {
          running: true,
          calls: 0,
          lastTool: null,
          subagent: null,
          text: null,
          failure: null,
          at: 1,
        },
      }),
    ).toBe("running");
    expect(activeGroup({ ...worker, waiting: "question 1 of 2" })).toBe(
      "needs_you",
    );
  });
});

describe("a page of the list", () => {
  const DAY = 86_400_000;
  const T0 = Date.UTC(2026, 10, 5, 12); // 2026-11-05 12:00 UTC
  const query = (
    over: Partial<AgentSessionsPageQuery> = {},
  ): AgentSessionsPageQuery => ({
    tab: "ended",
    needsYou: false,
    agent: undefined,
    q: "",
    page: 1,
    pageSize: 25,
    timeZone: "UTC",
    ...over,
  });
  // 30 ended attempts: 20 today, 10 yesterday; 3 live: a waiting one, a running one, an idle one.
  const union = (() => {
    const ended = Array.from({ length: 30 }, (_, i) =>
      ATTEMPT(
        `e${String(i).padStart(2, "0")}`,
        "succeeded",
        i < 20 ? T0 - i * 1000 : T0 - DAY - i * 1000,
      ),
    );
    const { rows, workersOmitted } = unionAgentSessions(
      sources({
        importers: [
          { ...IMPORTER, latestImportId: "idle", held: true, openedAt: T0 },
        ],
        workers: {
          sessions: [...ended, ATTEMPT("run", "running", T0)],
          total: 31,
        },
        goals: [{ ...GOAL, openedAt: T0 }],
        goalLive: () => ({ sessionId: "ses_goal_1", model: "x/y" }),
      }),
    );
    // The page's plumbing is what is under test; A7-Q's source has its own test above.
    const waiting = rows.map((row) =>
      row.kind === "goal" ? { ...row, waiting: "question 1 of 3" } : row,
    );
    return { rows: waiting, workersOmitted };
  })();

  test("tab counts are unfiltered, and the waiting count too", () => {
    const page = pageAgentSessions(
      union,
      query({ agent: "importer", q: "nothing matches this", needsYou: true }),
    );
    expect(page.counts).toEqual({ active: 3, ended: 30, all: 33, needsYou: 1 });
    expect(page.total).toBe(0);
  });

  test("Active is grouped Needs you, Running, Idle, and answered whole", () => {
    const page = pageAgentSessions(
      union,
      query({ tab: "active", pageSize: 25 }),
    );
    expect(page.sessions.map((r) => [r.kind, r.group])).toEqual([
      ["goal", "needs_you"],
      ["worker", "running"],
      ["importer", "idle"],
    ]);
    expect(page.groups).toEqual([
      { key: "needs_you", count: 1 },
      { key: "running", count: 1 },
      { key: "idle", count: 1 },
    ]);
  });

  test("Ended is grouped by day, newest first; a day that runs onto the next page keeps its full count and its label", () => {
    const first = pageAgentSessions(union, query({ pageSize: 25 }));
    expect(first.total).toBe(30);
    expect(first.sessions).toHaveLength(25);
    expect(first.groups).toEqual([
      { key: "day:2026-11-05", count: 20 },
      { key: "day:2026-11-04", count: 10 },
    ]);
    const second = pageAgentSessions(union, query({ page: 2, pageSize: 25 }));
    expect(second.page).toBe(2);
    expect(second.sessions).toHaveLength(5);
    expect(second.groups).toEqual([{ key: "day:2026-11-04", count: 10 }]);
  });

  test("days are the browser's: the same moments fall on other days in another zone", () => {
    // 12:00 UTC is 01:00 the next day in Auckland (UTC+13 in November).
    const page = pageAgentSessions(
      union,
      query({ pageSize: 50, timeZone: "Pacific/Auckland" }),
    );
    expect(page.groups.map((g) => g.key)).toEqual([
      "day:2026-11-06",
      "day:2026-11-05",
    ]);
    // An unknown zone is UTC, not a refusal.
    expect(
      pageAgentSessions(union, query({ timeZone: "Not/AZone" })).groups[0]?.key,
    ).toBe("day:2026-11-05");
  });

  test("one day formatter per read answers as dayIn does, an unknown zone as UTC", () => {
    const day = dayFormatter("Pacific/Auckland");
    expect(day(T0)).toBe(dayIn(T0, "Pacific/Auckland"));
    expect(day(T0)).toBe("2026-11-06");
    expect(dayFormatter("Not/AZone")(T0)).toBe("2026-11-05");
  });

  test("a page past the end is the last page; page size 50 and 100 are honoured", () => {
    expect(pageAgentSessions(union, query({ page: 9 })).page).toBe(2);
    expect(
      pageAgentSessions(union, query({ pageSize: 50 })).sessions,
    ).toHaveLength(30);
  });

  test("the Needs you toggle narrows the tab and counts what it hides, by group", () => {
    const page = pageAgentSessions(
      union,
      query({ tab: "active", needsYou: true }),
    );
    expect(page.sessions.map((r) => r.kind)).toEqual(["goal"]);
    expect(page.hidden).toEqual({ running: 1, idle: 1, ended: 0 });
    const all = pageAgentSessions(union, query({ tab: "all", needsYou: true }));
    expect(all.hidden).toEqual({ running: 1, idle: 1, ended: 30 });
    expect(pageAgentSessions(union, query({ tab: "active" })).hidden).toEqual({
      running: 0,
      idle: 0,
      ended: 0,
    });
  });

  test("All is Active's groups first, then Ended's days", () => {
    const page = pageAgentSessions(union, query({ tab: "all", pageSize: 25 }));
    expect(page.groups.map((g) => g.key)).toEqual([
      "needs_you",
      "running",
      "idle",
      "day:2026-11-05",
      "day:2026-11-04",
    ]);
    expect(page.groups.at(-1)?.count).toBe(10);
  });

  test("the agent filter keeps one kind; the text filter matches the name, where it lives and the agent", () => {
    expect(
      pageAgentSessions(
        union,
        query({ tab: "all", agent: "importer" }),
      ).sessions.map((r) => r.kind),
    ).toEqual(["importer"]);
    expect(
      pageAgentSessions(
        union,
        query({ tab: "all", q: "auto-LOAD" }),
      ).sessions.map((r) => r.kind),
    ).toEqual(["importer"]);
    expect(
      pageAgentSessions(
        union,
        query({ tab: "all", q: "question e01" }),
      ).sessions.map((r) => r.subjectId),
    ).toEqual(["e01"]);
    expect(
      pageAgentSessions(
        union,
        // Where it lives: the goal's Chat tab (bug-forge C2).
        query({ tab: "active", q: "chat" }),
      ).sessions.map((r) => r.kind),
    ).toEqual(["goal"]);
  });
});

describe("the full-access mark (slice 6b, goal port P8)", () => {
  test("Claude Code marks the roles the map makes full; Pi marks every session; an unconfigured instance (a removed OpenCode one too) falls back to Claude Code's row", () => {
    const driverOf = (id: string) =>
      id === "claude-code"
        ? "claude-code"
        : id === "pi-main"
          ? "pi"
          : undefined;
    const rows = unionAgentSessions(
      sources({
        driverOf,
        goals: [GOAL],
        importers: [
          {
            ...IMPORTER,
            latestImportId: "cc",
            harnessInstanceId: "claude-code",
          },
          { ...IMPORTER, latestImportId: "oc", harnessInstanceId: "opencode" },
          { ...IMPORTER, latestImportId: "pi", harnessInstanceId: "pi-main" },
          { ...IMPORTER, latestImportId: "gone", harnessInstanceId: "old" },
        ],
        workers: {
          sessions: [
            { ...ATTEMPT("w-cc", "running"), harnessInstanceId: "claude-code" },
            { ...ATTEMPT("w-none", "succeeded"), harnessInstanceId: null },
          ],
          total: 2,
        },
        planners: [
          {
            goalId: "g1",
            goalName: "Map auth",
            harnessSessionId: "p1",
            createdAt: 1,
            round: {
              roundId: "r1",
              status: "running",
              harnessInstanceId: "claude-code",
              model: "anthropic/claude-haiku-4-5",
              startedAt: 1,
              endedAt: null,
              disposition: null,
            },
          },
        ],
      }),
    ).rows;
    expect(rows.map((r) => [r.kind, r.subjectId, r.fullAccess])).toEqual([
      ["goal", "goal_1", true],
      ["importer", "cc", false],
      // Recorded on OpenCode before it was removed (goal port C1): no instance now.
      ["importer", "oc", false],
      ["importer", "pi", true],
      ["importer", "gone", false],
      ["worker", "w-cc", true],
      ["worker", "w-none", true],
      ["planner", "g1", true],
    ]);
    // A goal-agent session lives on the goal's Chat tab, named as the tab is (bug-forge C2,
    // A9 H2b: "Every session also appears in Agent sessions under Goal › Chat").
    expect(rows[0]?.surface).toEqual({
      section: "goals",
      place: "Chat",
      gone: false,
    });
  });
});

describe("a check keeps the driver its run recorded (F4 review 2, N2)", () => {
  const run = (over: {
    readonly runId: string;
    readonly instanceId: string | null;
    readonly driver: string | null;
    readonly permissions?: string | null;
    readonly startedAt?: number;
  }) => ({
    run: {
      runId: over.runId,
      triageId: `tri_${over.runId}`,
      targetId: "target-1",
      number: 1,
      trigger: "call" as const,
      definitionId: "triager",
      harnessSessionId: `ses_${over.runId}`,
      instanceId: over.instanceId,
      driver: over.driver,
      permissions: over.permissions ?? null,
      providerId: null,
      modelId: null,
      model: "m",
      thinking: null,
      startedAt: over.startedAt ?? AFTER_H,
      endedAt: (over.startedAt ?? AFTER_H) + 1,
      verdict: "valid" as const,
      cause: null,
      reason: "ok",
    },
    observationId: "obs_1",
    attemptId: "att_1",
    intentId: "int_1",
    goalId: null,
    dismissal: null,
    runs: 1,
    pending: false,
  });

  // A check is confined on both harnesses since Follow-ups H (ST5 F1), so no check that ran
  // since is marked, whether its driver was recorded or looked up.
  test("a check is not marked full access on either harness, whether its run recorded its driver or its instance is looked up, and after its instance left the instances file (Follow-ups H)", () => {
    const rows = unionAgentSessions(
      sources({
        // Neither instance is configured any more: the lookup knows no driver.
        driverOf: () => undefined,
        checks: [
          run({ runId: "pi-gone", instanceId: "pi-old", driver: "pi" }),
          run({
            runId: "cc-gone",
            instanceId: "cc-old",
            driver: "claude-code",
          }),
          // A run from before the column: the instance lookup decides, as it did.
          run({ runId: "before", instanceId: "pi-old", driver: null }),
        ],
      }),
    ).rows.filter((row) => row.kind === "triager");
    expect(rows.map((row) => [row.subjectId, row.fullAccess])).toEqual([
      ["pi-gone", false],
      ["cc-gone", false],
      ["before", false],
    ]);
    // Looked up, a configured Pi instance does not mark it either.
    const looked = unionAgentSessions(
      sources({
        driverOf: () => "pi",
        checks: [run({ runId: "pi-now", instanceId: "pi", driver: null })],
      }),
    ).rows.filter((row) => row.kind === "triager");
    expect(looked.map((row) => [row.subjectId, row.fullAccess])).toEqual([
      ["pi-now", false],
    ]);
  });

  test("a check shows what it ran with: what its run recorded, else the map as it stood when it started — a Pi check from before Follow-ups H ran with full access (Follow-ups L, fuh R1-L3)", () => {
    const rows = unionAgentSessions(
      sources({
        driverOf: () => "pi",
        checks: [
          // Recorded at its start: what it says, whatever the map says today.
          run({
            runId: "rec-full",
            instanceId: "pi",
            driver: "pi",
            permissions: "full",
          }),
          run({
            runId: "rec-reads",
            instanceId: "cc",
            driver: "claude-code",
            permissions: "reads",
          }),
          // From before 0058: a Pi run before Follow-ups H had a shell; one after did not.
          run({
            runId: "pi-before-h",
            instanceId: "pi",
            driver: "pi",
            startedAt: BEFORE_H,
          }),
          run({
            runId: "pi-after-h",
            instanceId: "pi",
            driver: "pi",
            startedAt: AFTER_H,
          }),
          // Its driver looked up, when the run did not record it.
          run({
            runId: "looked-before-h",
            instanceId: "pi",
            driver: null,
            startedAt: BEFORE_H,
          }),
          // Claude Code's checks were never full.
          run({
            runId: "cc-before-h",
            instanceId: "cc",
            driver: "claude-code",
            startedAt: BEFORE_H,
          }),
        ],
      }),
    ).rows.filter((row) => row.kind === "triager");
    expect(
      Object.fromEntries(rows.map((row) => [row.subjectId, row.fullAccess])),
    ).toEqual({
      "rec-full": true,
      "rec-reads": false,
      "pi-before-h": true,
      "pi-after-h": false,
      "looked-before-h": true,
      "cc-before-h": false,
    });
  });

  test("its row says result, never the id of the observation the result rests on; an observation's check is named by its observation", () => {
    const rows = unionAgentSessions(
      sources({
        driverOf: () => "claude-code",
        checks: [
          {
            ...run({ runId: "on-result", instanceId: "cc", driver: null }),
            subject: "result",
            observationId: "obs_000021_att_1",
          },
          {
            ...run({ runId: "on-positive", instanceId: "cc", driver: null }),
            subject: "observation",
            observationId: "obs_000021_att_1",
          },
        ],
      }),
    ).rows.filter((row) => row.kind === "triager");
    const result = rows.find((row) => row.subjectId === "on-result");
    expect(result?.subject).toBe(
      `Triage · result ${result?.check?.triageId ?? ""}`,
    );
    expect(result?.subject).not.toContain("obs_");
    expect(result?.check?.subject).toBe("result");
    const positive = rows.find((row) => row.subjectId === "on-positive");
    expect(positive?.subject).toBe("Triage · obs_000021_att_1");
    expect(positive?.check?.subject).toBeUndefined();
  });
});

describe("a worker's surface and every row's model spelling (bug-forge 7)", () => {
  const DRIVERS: Record<string, string> = {
    "claude-code": "claude-code",
    pi: "pi",
  };
  const driverOf = (instanceId: string) => DRIVERS[instanceId];

  test("a worker row carries its goal and intent and lives on the goal's Intents tab; with its goal gone, neither, struck through", () => {
    const rows = unionAgentSessions(
      sources({
        driverOf,
        workers: {
          sessions: [
            {
              ...ATTEMPT("w-here", "succeeded"),
              goalId: "goal_1",
              intentId: "int_1",
              goalPresent: true,
              goalName: "Map the billing API",
            },
            {
              ...ATTEMPT("w-gone", "failed"),
              goalId: "goal_x",
              intentId: "int_x",
              goalPresent: false,
            },
          ],
          total: 2,
        },
      }),
    ).rows;
    const here = rows.find((row) => row.subjectId === "w-here");
    expect([here?.goalId, here?.intentId]).toEqual(["goal_1", "int_1"]);
    // The crumb names the goal, as a planner stage row's does (bug-forge A fix 1, L2).
    expect(here?.surface).toEqual({
      section: "goals",
      place: "Map the billing API",
      gone: false,
    });
    const gone = rows.find((row) => row.subjectId === "w-gone");
    // No title to name once the goal is gone: the tab's name, struck through.
    expect(gone?.surface).toEqual({
      section: "goals",
      place: "Intents",
      gone: true,
    });
    expect(gone?.goalId).toBeUndefined();
    expect(gone?.intentId).toBeUndefined();
    expect(gone?.surface.gone).toBe(true);
  });

  test("worker, planner and stage rows spell the model as it was chosen: Claude Code's id alone, Pi's provider/model, an unknown instance's join kept", () => {
    const rows = unionAgentSessions(
      sources({
        driverOf,
        goals: [{ ...GOAL, model: "claude-opus-5" }],
        workers: {
          sessions: [
            {
              ...ATTEMPT("w-cc", "running"),
              harnessInstanceId: "claude-code",
              model: "anthropic/claude-opus-5",
              provenance: { providerId: "anthropic", modelId: "claude-opus-5" },
            },
            {
              ...ATTEMPT("w-pi", "succeeded"),
              harnessInstanceId: "pi",
              model: "openai/gpt-5.6-sol",
              provenance: { providerId: "openai", modelId: "gpt-5.6-sol" },
            },
            {
              ...ATTEMPT("w-old", "succeeded"),
              harnessInstanceId: "retired",
              model: "zai/glm-5.3",
              provenance: { providerId: "zai", modelId: "glm-5.3" },
            },
          ],
          total: 3,
        },
        planners: [
          {
            goalId: "g1",
            goalName: "Map auth",
            harnessSessionId: "p1",
            createdAt: 1,
            round: {
              roundId: "r1",
              status: "settled",
              harnessInstanceId: "claude-code",
              model: "anthropic/claude-haiku-4-5",
              provenance: {
                providerId: "anthropic",
                modelId: "claude-haiku-4-5",
              },
              startedAt: 1,
              endedAt: 2,
              disposition: null,
            },
          },
        ],
        stages: [
          {
            roundId: "rnd_1",
            roundNumber: 1,
            roundStatus: "settled",
            stage: 1,
            role: "main",
            definitionId: "main-agent",
            harnessSessionId: "ses_main",
            harnessInstanceId: "claude-code",
            permissions: null,
            model: "anthropic/claude-haiku-4-5",
            provenance: {
              providerId: "anthropic",
              modelId: "claude-haiku-4-5",
            },
            status: "done",
            startedAt: 1,
            endedAt: 2,
            goalId: "g1",
            goalName: "Map auth",
          },
        ],
      }),
    ).rows;
    const model = (key: string) => rows.find((row) => row.key === key)?.model;
    // The goal-agent row's own spelling, which the others now match.
    expect(model("goal:goal_1")).toBe("claude-opus-5");
    expect(model("worker:w-cc")).toBe("claude-opus-5");
    expect(model("worker:w-pi")).toBe("openai/gpt-5.6-sol");
    expect(model("worker:w-old")).toBe("zai/glm-5.3");
    expect(model("planner:g1")).toBe("claude-haiku-4-5");
    expect(model("stage:rnd_1:1")).toBe("claude-haiku-4-5");
  });
});

describe("each round's stage sessions (slice 6c §7, goal port D1)", () => {
  const STAGE = (
    over: Partial<NonNullable<AgentSessionSources["stages"]>[number]> = {},
  ): NonNullable<AgentSessionSources["stages"]>[number] => ({
    roundId: "rnd_1",
    roundNumber: 2,
    roundStatus: "settled",
    stage: 2,
    role: "main",
    definitionId: "main-agent",
    harnessSessionId: "ses_main",
    harnessInstanceId: "claude-code",
    permissions: null,
    model: "anthropic/claude-haiku-4-5",
    provenance: { providerId: "anthropic", modelId: "claude-haiku-4-5" },
    status: "done",
    startedAt: AFTER_H,
    endedAt: AFTER_H + 10,
    goalId: "g1",
    goalName: "Map auth",
    ...over,
  });
  const driverOf = (id: string) =>
    id === "claude-code" ? "claude-code" : id === "pi-main" ? "pi" : undefined;

  test("main agent and challengers are each a row with role, round, goal and instance; only the main agent is marked, on Claude Code and on Pi: a Pi challenger is confined (Follow-ups H)", () => {
    const rows = unionAgentSessions(
      sources({
        driverOf,
        stages: [
          STAGE(),
          STAGE({
            stage: 1,
            role: "challenger",
            definitionId: "challenger",
            harnessSessionId: "ses_ch",
          }),
          STAGE({
            roundId: "rnd_2",
            roundNumber: 3,
            harnessInstanceId: "pi-main",
            harnessSessionId: "ses_pi_main",
          }),
          STAGE({
            roundId: "rnd_2",
            roundNumber: 3,
            stage: 1,
            role: "challenger",
            harnessInstanceId: "pi-main",
            harnessSessionId: "ses_pi_ch",
          }),
        ],
      }),
    ).rows;
    expect(rows[0]?.roundId).toBe("rnd_1");
    expect(
      rows.map((row) => [
        row.key,
        row.kind,
        row.stageRole,
        row.round,
        row.subject,
        row.surface.place,
        row.harnessInstanceId,
        row.fullAccess,
      ]),
    ).toEqual([
      [
        "stage:rnd_1:2",
        "planner",
        "main",
        2,
        "Round 2 · main agent",
        "Map auth",
        "claude-code",
        true,
      ],
      [
        "stage:rnd_1:1",
        "planner",
        "challenger",
        2,
        "Round 2 · challenger 1",
        "Map auth",
        "claude-code",
        false,
      ],
      [
        "stage:rnd_2:2",
        "planner",
        "main",
        3,
        "Round 3 · main agent",
        "Map auth",
        "pi-main",
        true,
      ],
      [
        "stage:rnd_2:1",
        "planner",
        "challenger",
        3,
        "Round 3 · challenger 1",
        "Map auth",
        "pi-main",
        false,
      ],
    ]);
  });

  test("a stage shows what it ran with: a Pi challenger or butler from before Follow-ups H had full access; a recorded entry is read as recorded (Follow-ups L, fuh R1-L3)", () => {
    const rows = unionAgentSessions(
      sources({
        driverOf,
        stages: [
          STAGE({
            stage: 1,
            role: "challenger",
            harnessInstanceId: "pi-main",
            harnessSessionId: "ses_pi_ch_old",
            startedAt: BEFORE_H,
          }),
          STAGE({
            roundId: "rnd_2",
            stage: 3,
            role: "butler",
            harnessInstanceId: "pi-main",
            harnessSessionId: "ses_pi_butler_old",
            startedAt: BEFORE_H,
          }),
          STAGE({
            roundId: "rnd_3",
            stage: 1,
            role: "challenger",
            harnessInstanceId: "claude-code",
            harnessSessionId: "ses_cc_ch_old",
            startedAt: BEFORE_H,
          }),
          STAGE({
            roundId: "rnd_4",
            stage: 1,
            role: "challenger",
            harnessInstanceId: "pi-main",
            harnessSessionId: "ses_pi_ch_rec",
            permissions: "preapproved",
            startedAt: BEFORE_H,
          }),
        ],
      }),
    ).rows;
    expect(
      Object.fromEntries(rows.map((row) => [row.sessionId, row.fullAccess])),
    ).toEqual({
      ses_pi_ch_old: true,
      ses_pi_butler_old: true,
      ses_cc_ch_old: false,
      ses_pi_ch_rec: false,
    });
  });

  test("a running stage of a running round is live; a finished one says how it ended", () => {
    const rows = unionAgentSessions(
      sources({
        stages: [
          STAGE({ status: "running", roundStatus: "running", endedAt: null }),
          STAGE({ roundId: "r-done" }),
          STAGE({ roundId: "r-skip", status: "skipped" }),
          STAGE({
            roundId: "r-cut",
            status: "interrupted",
            roundStatus: "stopped",
          }),
          STAGE({
            roundId: "r-unk",
            status: "interrupted",
            roundStatus: "uncertain",
          }),
        ],
      }),
    ).rows;
    expect(rows.map((row) => [row.state, row.outcome, row.detail])).toEqual([
      ["live", null, null],
      ["ended", "completed", null],
      ["ended", "failed", "skipped"],
      ["ended", "stopped", "interrupted"],
      ["ended", "unknown", "interrupted"],
    ]);
  });
});

describe("check sessions on reports (findings loop F6b-2, A7 E9)", () => {
  const reportRun = (over: {
    readonly runId: string;
    readonly stage: "triage" | "review";
    readonly verdict:
      "valid" | "dismissed" | "couldnt_check" | "accepted" | "returned" | null;
    readonly endedAt?: number | null;
    readonly driver?: string | null;
    readonly permissions?: string | null;
    readonly startedAt?: number;
    readonly reportState?:
      "accepted" | "returned" | "dismissed" | "reviewing" | "review_failed";
    readonly count?: number | null;
  }) => ({
    run: {
      runId: over.runId,
      reportId: "R-12",
      targetId: "target-1",
      stage: over.stage,
      number: 1,
      trigger: "submit" as const,
      definitionId: null,
      harnessSessionId: `ses_${over.runId}`,
      instanceId: "cc",
      driver: over.driver ?? "claude-code",
      permissions: over.permissions ?? null,
      providerId: null,
      modelId: null,
      model: "claude-haiku-4-5",
      thinking: null,
      startedAt: over.startedAt ?? AFTER_H,
      endedAt: over.endedAt === undefined ? AFTER_H + 10 : over.endedAt,
      verdict: over.verdict,
      cause: null,
      reason: "why",
    },
    attemptId: "att_2",
    intentId: "int_1",
    goalId: "goal_1",
    goalName: "Billing auth",
    reportState: over.reportState ?? "returned",
    findingId: over.reportState === "accepted" ? "F-6" : null,
    runs: 1,
    count: over.count ?? 1,
  });

  const union = (checking = false) =>
    unionAgentSessions(
      sources({
        driverOf: () => "claude-code",
        reportChecks: [
          reportRun({ runId: "rv1", stage: "review", verdict: "returned" }),
          reportRun({
            runId: "rv2",
            stage: "review",
            verdict: "accepted",
            reportState: "accepted",
            count: null,
          }),
          reportRun({ runId: "tr1", stage: "triage", verdict: "valid" }),
          reportRun({
            runId: "live",
            stage: "review",
            verdict: null,
            endedAt: null,
            reportState: "reviewing",
          }),
          reportRun({
            runId: "pi",
            stage: "review",
            verdict: "accepted",
            driver: "pi",
            reportState: "accepted",
          }),
        ],
        reportChecking: () => checking,
      }),
    ).rows;

  test("a review run is a report reviewer's row named for its report; a triage run is the triager's", () => {
    const rows = union();
    const review = rows.find((row) => row.subjectId === "rv1");
    expect(review?.kind).toBe("report_reviewer");
    expect(review?.subject).toBe("Report review · R-12");
    expect(review?.key).toBe("report-run:rv1");
    expect(review?.goalId).toBe("goal_1");
    expect(review?.intentId).toBe("int_1");
    expect(review?.surface).toEqual({
      section: "goals",
      place: "Billing auth",
      gone: false,
    });
    expect(review?.reportCheck).toMatchObject({
      runId: "rv1",
      reportId: "R-12",
      stage: "review",
      attemptId: "att_2",
      verdict: "returned",
      count: 1,
    });
    expect(review?.outcome).toBe("completed");
    const triage = rows.find((row) => row.subjectId === "tr1");
    expect(triage?.kind).toBe("triager");
    expect(triage?.subject).toBe("Triage · R-12");
    // Only the run that sent the report back says which return or dismissal it was.
    expect(triage?.reportCheck?.count).toBeNull();
    expect(
      rows.find((row) => row.subjectId === "rv2")?.reportCheck?.findingId,
    ).toBe("F-6");
  });

  test("an open run is live only while this process checks its report; else it reads stopped", () => {
    expect(union(true).find((row) => row.subjectId === "live")).toMatchObject({
      state: "live",
      outcome: null,
    });
    expect(union(false).find((row) => row.subjectId === "live")).toMatchObject({
      state: "ended",
      outcome: "stopped",
    });
  });

  test("a reviewer carries no full-access mark on either harness: a Pi one is confined as a Claude Code one is (Follow-ups H)", () => {
    const rows = union();
    expect(rows.find((row) => row.subjectId === "pi")?.fullAccess).toBe(false);
    expect(rows.find((row) => row.subjectId === "rv1")?.fullAccess).toBe(false);
  });

  test("a Pi report check from before Follow-ups H carries the mark it ran with; one that recorded its entry reads that (Follow-ups L, fuh R1-L3)", () => {
    const rows = unionAgentSessions(
      sources({
        driverOf: () => undefined,
        reportChecks: [
          reportRun({
            runId: "pi-old",
            stage: "review",
            verdict: "accepted",
            driver: "pi",
            startedAt: BEFORE_H,
          }),
          reportRun({
            runId: "pi-rec",
            stage: "triage",
            verdict: "valid",
            driver: "pi",
            permissions: "preapproved",
            startedAt: BEFORE_H,
          }),
          reportRun({
            runId: "cc-old",
            stage: "review",
            verdict: "returned",
            startedAt: BEFORE_H,
          }),
        ],
      }),
    ).rows;
    expect(
      Object.fromEntries(rows.map((row) => [row.subjectId, row.fullAccess])),
    ).toEqual({ "pi-old": true, "pi-rec": false, "cc-old": false });
  });

  test("Hide checks hides them and counts them; choosing Report reviewer shows them whatever the toggle says", () => {
    const rows = union();
    const base = {
      tab: "all" as const,
      needsYou: false,
      q: "",
      page: 1,
      pageSize: 25,
      timeZone: "UTC",
    };
    const hidden = pageAgentSessions(
      { rows, workersOmitted: 0 },
      { ...base, agent: undefined },
    );
    expect(hidden.sessions).toHaveLength(0);
    expect(hidden.hidden.checks).toBe(5);
    const chosen = pageAgentSessions(
      { rows, workersOmitted: 0 },
      { ...base, agent: "report_reviewer" },
    );
    expect(
      chosen.sessions
        .map((row) => row.subjectId)
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(["live", "pi", "rv1", "rv2"]);
    expect(chosen.hidden.checks).toBeUndefined();
    const shown = pageAgentSessions(
      { rows, workersOmitted: 0 },
      { ...base, agent: undefined, showChecks: true },
    );
    expect(shown.sessions).toHaveLength(5);
  });
});
