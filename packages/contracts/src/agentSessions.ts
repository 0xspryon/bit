import { Schema } from "effect";

import { ReportStage, ReportState } from "./reports";
import { ImporterSessionTally } from "./scopeImport";
import { TriageCause, TriageVerdict } from "./triage";

/**
 * Which agent a long-running session is, and so which surface it belongs to.
 *
 * The planner is the fourth (A7 U8b): one row per goal's planner lineage, the session every
 * planning round of that goal resumes, read with its latest round (`planner_rounds` carries
 * the session, instance, model and a status).
 */
export const AgentSessionKind = Schema.Literals([
  "goal",
  "importer",
  "worker",
  "planner",
  // A triager's run on one positive (findings loop F4): a check session. The operator can
  // read it and not message it; whether the triager could only read is its harness's.
  "triager",
  // A reviewer's run on one report a worker submitted on a finding intent (findings loop
  // F6b-2, A7 E9): a check session like the triager's. A report's triage runs are the
  // triager's rows; only its review runs are this kind's.
  "report_reviewer",
]);
export type AgentSessionKind = typeof AgentSessionKind.Type;

/**
 * The kinds that are **checks** (findings loop F4, A7 E9): short sessions bit
 * starts itself — one per positive a worker records. They are listed under their own
 * heading in the agent filter, and the default view leaves them out behind the Hide checks
 * toggle, since they are many; choosing one of these kinds in the filter shows them.
 */
export const AGENT_SESSION_CHECK_KINDS: readonly AgentSessionKind[] = [
  "triager",
  "report_reviewer",
];

/** Whether a kind is a check session. */
export const isCheckSession = (kind: AgentSessionKind): boolean =>
  AGENT_SESSION_CHECK_KINDS.includes(kind);

/**
 * Three states, because there are three different things an operator can be told, and the
 * composer's disabled states (importer-conversation design, S3) already turn on the difference
 * between the last two.
 *
 * - `live` — this process **holds** the session right now: for a goal conversation, its scope
 *   is open; for an importer, its scope, credential and MCP registration are live — which is
 *   true between turns as well as during one, because the session outlives a turn; for a
 *   worker, its attempt is running.
 * - `dormant` — an index row exists, this process does not hold it, and **nothing recorded
 *   its authority ending for good**. After a restart this is every goal conversation and every
 *   unended importer session; an importer session closed by a shutdown, a refused prompt or a
 *   failed open reads the same, with the reason in `detail`. The harness may still have the
 *   session; nothing here can act through it; **a message to it opens it again**.
 * - `ended` — something recorded that the session's authority is over *for good*: an importer
 *   session the operator ended (its tools refuse every write and a message does not reopen
 *   it), a worker attempt in a final status.
 *
 * `dormant` and `ended` are not two shades of "not running". One is a fact about this
 * server's memory and is undone by a message; the other is a fact about the session's
 * authority and is not.
 */
export const AgentSessionState = Schema.Literals(["live", "ended", "dormant"]);
export type AgentSessionState = typeof AgentSessionState.Type;

/** The rail section a session's surface is under, whose sidebar icon its breadcrumb uses. */
export const AgentSessionSection = Schema.Literals([
  "goals",
  "assets",
  "workers",
]);
export type AgentSessionSection = typeof AgentSessionSection.Type;

/** Each section's name as the rail says it, which a breadcrumb repeats and the text filter matches. */
export const AGENT_SESSION_SECTION_LABEL: Record<AgentSessionSection, string> =
  {
    goals: "Goals",
    assets: "Scope",
    workers: "Workers",
  };

/**
 * Each kind's agent as the list names it (A7 E1): the Agent column, the agent filter, and
 * what the text filter matches. The importer is named for its page, Auto-load.
 */
export const AGENT_SESSION_AGENT_LABEL: Record<AgentSessionKind, string> = {
  goal: "Goal agent",
  importer: "Auto-load",
  worker: "Worker",
  planner: "Planner",
  triager: "Triager",
  report_reviewer: "Report reviewer",
};

export const AgentSessionSurface = Schema.Struct({
  section: AgentSessionSection,
  /** The place within the section: a goal's name, `Auto-load`. */
  place: Schema.String,
  gone: Schema.Boolean,
});
export type AgentSessionSurface = typeof AgentSessionSurface.Type;

/**
 * What a session has been doing, summarised by this process from the narration it
 * published (A7 U8b) — never asked of a harness. Kept in memory, per session, for the
 * sessions this process has narrated since it started; a restart begins with none.
 */
export const AgentSessionActivity = Schema.Struct({
  /** Whether a turn is in flight: something was narrated after the last turn's outcome. */
  running: Schema.Boolean,
  /** Tool calls in the current (or last) turn. */
  calls: Schema.Int,
  /**
   * The last tool it called in that turn, as the list names it: an MCP tool without its
   * `mcp__<server>__` prefix (the server is bit's own, per session, and says nothing).
   */
  lastTool: Schema.NullOr(Schema.String),
  /**
   * The sub-agent running in that turn, by its type or, failing that, its task's short
   * description; null when none is running. Agent text: drawn isolated, as plain text.
   */
  subagent: Schema.NullOr(Schema.String),
  /** The last line of what it last wrote, shortened; null before it wrote anything. */
  text: Schema.NullOr(Schema.String),
  /**
   * Why the last turn failed, in the harness's own words (one line, capped), or null. Set
   * by a turn that ended with an error ("Free usage limit reached"); cleared when the next
   * turn starts. Untrusted text: a provider's error can quote anything.
   */
  failure: Schema.NullOr(Schema.String),
  /** When the last of it was narrated, in epoch milliseconds. */
  at: Schema.Int,
});
export type AgentSessionActivity = typeof AgentSessionActivity.Type;

/**
 * How a session that is no longer running ended (A7 E5): `completed`; `stopped` by the
 * operator or interrupted; `failed`; `empty`, which ended without writing anything; and
 * `unknown`, which ended in a way nobody could tell — a worker attempt or a planner round
 * whose status is `uncertain`. Unknown is not failure: the list draws it neutrally, and
 * failure stays the only outcome in colour.
 *
 * A session this server merely does not hold — a goal conversation after a restart, an
 * importer session a shutdown let go — has **no** outcome: it did not end, and a message
 * carries it on. Its row is `dormant` with `outcome: null`.
 */
export const AgentSessionOutcome = Schema.Literals([
  "completed",
  "stopped",
  "failed",
  "empty",
  "unknown",
]);
export type AgentSessionOutcome = typeof AgentSessionOutcome.Type;

/**
 * One row of the "Agent sessions" list: a session of any kind, in the one shape the list
 * draws.
 *
 * **A read-time union, not a table.** Each kind's index row is written inside its own
 * surface's transaction, and the subjects differ (a goal, an import, an attempt), so there is
 * deliberately no shared store behind this. The route reads the indexes and folds them into
 * this view, and `kind` says which to go to for the real screen.
 */
export const AgentSessionView = Schema.Struct({
  kind: AgentSessionKind,
  /** Unique within one answer: `kind` and the subject's id, never the harness session id. */
  key: Schema.String,
  /** The harness's own id for the session, for display and for a future deep link. */
  sessionId: Schema.String,
  /**
   * What the session is about, in words: the goal's name, the worker's question, and for the
   * importer the fixed `Scope import` — the importer is about the target's scope, and which
   * program pages it read is the importer's own screen's to say.
   */
  subject: Schema.String,
  /**
   * The id of the thing the session is about, in the surface's own terms: the goal id, the
   * import id a message to the session is addressed to, the attempt id.
   */
  subjectId: Schema.String,
  /**
   * The goal-agent session a `goal` row is (goal-loop slice 6a): a goal has several, each
   * its own row, and the Chat tab opens on it (`?session=`). Absent on every other kind.
   */
  goalSessionId: Schema.optionalKey(Schema.String),
  /**
   * A worker row's goal and intent (bug-forge 7): its surface is the goal's Intents tab with
   * that intent open and the attempt ({@link subjectId}) in view (A7: every session opens on
   * its surface). Absent on every other kind, and on a worker row whose goal is gone, which
   * opens the attempt's transcript on its own.
   */
  goalId: Schema.optionalKey(Schema.String),
  intentId: Schema.optionalKey(Schema.String),
  /**
   * For a planner stage session (slice 6c §7, goal port D1): its round, that round's number
   * within its goal, and which of the round's agents it is. Absent on
   * every other row.
   */
  roundId: Schema.optionalKey(Schema.String),
  round: Schema.optionalKey(Schema.Int),
  stageRole: Schema.optionalKey(
    Schema.Literals(["main", "challenger", "butler", "fallback", "evaluator"]),
  ),
  /**
   * The harness instance that minted the session, or null where none was recorded. Resolved
   * to a name — and compared against the instances this server runs, to mark a session whose
   * harness is gone — by the caller, as the importer picker does: the server answering this
   * route is not the one holding the browser's harness listing.
   */
  harnessInstanceId: Schema.NullOr(Schema.String),
  /**
   * The model as it was chosen — the catalogue's id, as a goal-agent row records it:
   * `claude-opus-5` on a Claude Code instance, `openai/gpt-5.6-sol` on Pi (bug-forge 7:
   * worker, planner and stage rows once showed the provenance join `anthropic/claude-…`).
   * A row on an instance this server does not configure keeps that join. Null when not
   * known: a goal conversation whose row was written before `0030` (`goal_sessions` recorded the session and the
   * instance and no model until then) and which this process does not hold; those are not
   * backfilled with a guess.
   */
  model: Schema.NullOr(Schema.String),
  /** When the session was opened, in epoch milliseconds. */
  startedAt: Schema.Int,
  state: AgentSessionState,
  /**
   * One word of why, where the kind has it: a worker attempt's execution status, an importer
   * session's recorded end reason (beside `ended` for an operator's end, beside `dormant` for
   * a shutdown, a refused prompt or a failed open). Null where the kind has nothing to add.
   */
  detail: Schema.NullOr(Schema.String),
  /** What the session wrote, for the one kind that derives it (the importer), else null. */
  tally: Schema.NullOr(ImporterSessionTally),
  /**
   * The harness's title for the session, where it was asked for (`titles=1`) and the kind
   * has one — the importer's, read as the importer's own list reads it (S9) — else null.
   * Never stored: a title is the harness's, read through.
   */
  title: Schema.NullOr(Schema.String),
  /**
   * Where the session lives, as the row's breadcrumb draws it: the rail section (whose icon
   * it borrows) and the place within it. `gone` marks a surface that no longer exists; the
   * row then draws it struck through and still opens.
   */
  surface: AgentSessionSurface,
  /** The latest thing known to have happened in it, in epoch milliseconds. */
  lastActivityAt: Schema.Int,
  /** What it is doing now, from what it narrated through this process; null if nothing. */
  activity: Schema.NullOr(AgentSessionActivity),
  /**
   * What it is waiting on the operator for, in words, or null. **Always null until A7-Q**
   * (the question dock) supplies a pending question; the list's Needs you group, toggle and
   * counts already turn on it.
   */
  waiting: Schema.NullOr(Schema.String),
  /**
   * How a finished session ended; null while it is live, and null for a `dormant` one that
   * did not end — this server let it go, and a message carries it on.
   */
  outcome: Schema.NullOr(AgentSessionOutcome),
  /**
   * Whether a message to it carries it on: a goal conversation of an active goal, or an
   * importer session not ended by the operator whose agent this server still defines and
   * whose harness it still runs (`importerReopen`'s refusals). Always false while live —
   * there is nothing to carry on — and for a worker attempt or a planner round.
   */
  resumable: Schema.Boolean,
  /** The row's group on this page: `needs_you`, `running`, `idle`, or `day:<YYYY-MM-DD>`. */
  group: Schema.String,
  /**
   * The agent definition the session runs as, by its label — "Importer", "Goal agent",
   * "Planner main agent", "Worker" — from this target's definitions (goal-loop slice 3).
   */
  definition: Schema.String,
  /**
   * Whether the session runs with full access: every tool without asking (goal-loop slice
   * 6b, goal port P8). A session of a worker, the goal agent or the planner's main agent on
   * either harness, and a Pi importer; Pi's checks, butler and challengers are confined
   * (Follow-ups H). `@bit/prompts`' `runsWithFullAccess` decides it from the one map. The
   * list marks it so the operator sees which agents can do anything.
   */
  fullAccess: Schema.Boolean,
  /**
   * For a check session (findings loop F4, A7 E9): what it checked and what it answered.
   * Its row's second line is the verdict in the agent's own word, its mark mirrors it, and
   * the row opens the session, with no message box, and a way back to the attempt it checked. Absent
   * on every other kind.
   */
  check: Schema.optionalKey(
    Schema.Struct({
      runId: Schema.String,
      triageId: Schema.String,
      /** The worker attempt whose positive it checked: where the row's crumb ends. */
      attemptId: Schema.String,
      /** The observation the claim became; null for one dismissed in its call. */
      observationId: Schema.NullOr(Schema.String),
      /**
       * `result` when it checked the result an attempt ended with (findings loop F5), not a
       * positive observation: the row then names the result, never the observation the
       * result rests on (F5 review 1, L1). Absent: an observation.
       */
      subject: Schema.optionalKey(Schema.Literals(["observation", "result"])),
      /** What it answered; null while it runs and for a run that gave no verdict. */
      verdict: Schema.NullOr(TriageVerdict),
      /** Why the claim was left unchecked, for a run without a `valid` or `dismissed`. */
      cause: Schema.NullOr(TriageCause),
      /** Which dismissal in its attempt this was (1–3), for one dismissed in its call. */
      dismissal: Schema.NullOr(Schema.Int),
      /** Which run of the claim this is, and how many it has had: "run 2 of 3". */
      run: Schema.Int,
      runs: Schema.Int,
      /**
       * Whether the claim it checked is still waiting for a decision **now** (F4 review 1,
       * N4). A run that could not check says "the intent waits on you" only while this is
       * true: a later run, or the operator, may have settled the claim since, and the
       * older run's row must not go on asking.
       */
      claimPending: Schema.Boolean,
      /** The claim was left unchecked in YOLO mode (round yolo1): it waits for nobody. */
      unchecked: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  /**
   * For a check session on a **report** (findings loop F6b-2, A7 E9): one run of the
   * triager or the reviewer on a report a worker submitted. Its row is named for the report
   * ("Report review · R-12", "Triage · R-12"), its second line is the run's verdict —
   * Accepted · stored as F-6, Returned · return 1 of 3, Dismissed · 2 of 3, Couldn't check —
   * and it opens read-only like a positive's check. Absent on every other row.
   */
  reportCheck: Schema.optionalKey(
    Schema.Struct({
      runId: Schema.String,
      reportId: Schema.String,
      stage: ReportStage,
      /** The worker attempt the report was submitted under: where the row's crumb ends. */
      attemptId: Schema.String,
      /** What this run answered; null while it runs and for a run that gave none. */
      verdict: Schema.NullOr(
        Schema.Literals([
          "valid",
          "dismissed",
          "couldnt_check",
          "accepted",
          "returned",
        ]),
      ),
      /** The run's reason in its own words, or why it ended without a verdict. */
      reason: Schema.NullOr(Schema.String),
      /** Where the report stands now, whatever this run came to. */
      reportState: ReportState,
      /** The report was left unchecked in YOLO mode (round yolo1): it waits for nobody. */
      unchecked: Schema.optionalKey(Schema.Literal(true)),
      /** The finding its acceptance stored ("F-6"), for an accepted report. */
      findingId: Schema.NullOr(Schema.String),
      /** Which return (or dismissal) of its worker session the report was: "1 of 3". */
      count: Schema.NullOr(Schema.Int),
      /** Which run of the report's stage this is, and how many it has had: "run 2 of 3". */
      run: Schema.Int,
      runs: Schema.Int,
    }),
  ),
});
export type AgentSessionView = typeof AgentSessionView.Type;

/** Which tab the list is on: live sessions, finished ones, or both. */
export const AgentSessionsTab = Schema.Literals(["active", "ended", "all"]);
export type AgentSessionsTab = typeof AgentSessionsTab.Type;

/** Rows per page (A7 E5). */
export const AGENT_SESSION_PAGE_SIZES = [25, 50, 100] as const;
export const AgentSessionsPageSize = Schema.Literals(["25", "50", "100"]);

/**
 * What a read of the list asks for. Every field optional: none is Active, every agent, no
 * text, page 1 of 25, grouped by day in UTC, no titles.
 */
export const AgentSessionsQuery = {
  tab: Schema.optional(AgentSessionsTab),
  /** `1` narrows the tab to sessions waiting on the operator. */
  needsYou: Schema.optional(Schema.Literal("1")),
  /** One kind, or absent for every agent. */
  agent: Schema.optional(AgentSessionKind),
  /** Matched, case-insensitively, against each row's name and where it lives. */
  q: Schema.optional(Schema.String),
  page: Schema.optional(Schema.FiniteFromString),
  pageSize: Schema.optional(AgentSessionsPageSize),
  /** The browser's IANA time zone, which ended rows are grouped into days by. */
  tz: Schema.optional(Schema.String),
  /** `1` asks the harnesses for the titles of the importer rows on this page. */
  titles: Schema.optional(Schema.Literal("1")),
  /**
   * `1` shows check sessions among the rest: the Hide checks toggle turned off. Absent,
   * they are left out — unless `agent` names a check kind, which shows them regardless.
   */
  checks: Schema.optional(Schema.Literal("1")),
};

/** One group on a page, with its count over the whole filtered list, not just this page. */
export const AgentSessionGroup = Schema.Struct({
  key: Schema.String,
  count: Schema.Int,
});
export type AgentSessionGroup = typeof AgentSessionGroup.Type;

export const AgentSessionsView = Schema.Struct({
  /** This page's rows, in display order: Active by group, Ended by day, newest first. */
  sessions: Schema.Array(AgentSessionView),
  /** The groups this page draws, in order, each with its full count across pages. */
  groups: Schema.Array(AgentSessionGroup),
  /**
   * The tabs' counts and the waiting count, **unfiltered** — by the toggle, the agent and the
   * text alike — so changing a filter never makes the totals jump (A7 E2).
   */
  counts: Schema.Struct({
    active: Schema.Int,
    ended: Schema.Int,
    all: Schema.Int,
    needsYou: Schema.Int,
  }),
  /** How many rows the filtered tab holds, which the range ("1–25 of 123") is out of. */
  total: Schema.Int,
  /** The page answered (clamped into range), and its size. */
  page: Schema.Int,
  pageSize: Schema.Int,
  /**
   * What the Needs you toggle hides from the tab, by group, after the other filters: zero
   * when the toggle is off. Feeds "3 more active sessions are hidden by this filter".
   */
  hidden: Schema.Struct({
    running: Schema.Int,
    idle: Schema.Int,
    ended: Schema.Int,
    /**
     * How many check sessions the Hide checks toggle leaves out of this tab, after the
     * agent and text filters: zero when it is off, or when the agent filter names a check
     * kind. Feeds the quiet line "12 check sessions are hidden".
     */
    checks: Schema.optionalKey(Schema.Int),
  }),
  /**
   * How many worker sessions the target has beyond those read. Worker attempts accumulate
   * with every intent the hunt runs, so they are bounded and the other kinds are not; the
   * number is here so a truncated list says so rather than looking complete.
   */
  workersOmitted: Schema.Int,
});
export type AgentSessionsView = typeof AgentSessionsView.Type;
