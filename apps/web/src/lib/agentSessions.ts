/**
 * What the Agent sessions list says about a row, as pure functions of the server's view.
 *
 * Kept out of the component so the words are testable and so the component stays a layout:
 * the one decision in here that is not wording is {@link harnessOf}, which is where a session
 * whose harness this server no longer runs is *marked rather than hidden*, and
 * {@link placeOfSession}, which is where a row's destination became an address.
 */
import { dayText } from "./dates";
import {
  MAX_REPORT_DISMISSALS,
  MAX_TRIAGE_DISMISSALS,
  TRIAGE_CAUSE_LABELS,
  type AgentSessionKind,
  type AgentSessionView,
  type HarnessInstanceView,
} from "@bit/contracts";

import type { Place } from "./place";
import { returnedCheckWords } from "./reportsText";

export const KIND_LABEL: Record<AgentSessionKind, string> = {
  goal: "Goal",
  importer: "Importer",
  worker: "Worker",
  planner: "Planner",
  triager: "Triager",
  report_reviewer: "Report reviewer",
};

/**
 * The state's word, with the kind's own word beside it where the kind has one.
 *
 * Three states, three sentences. **`Not running` is `dormant`, and it is not "ended"**: this
 * server is not holding the session — every goal conversation after a restart, an importer
 * session a shutdown closed — and nothing recorded that its authority was over for good, so a
 * message reopens it. `Ended` is the other fact: the operator ended it and it stays ended.
 * The words differ on purpose; the composer's disabled states rely on the same difference.
 */
export const stateLabel = (
  session: Pick<AgentSessionView, "state" | "detail">,
): string => {
  const reason =
    session.detail === null ? "" : ` · ${session.detail.replaceAll("_", " ")}`;
  switch (session.state) {
    case "live":
      return "Live";
    case "ended":
      return `Ended${reason}`;
    case "dormant":
      return `Not running${reason}`;
  }
};

export const stateTitle = (
  session: Pick<AgentSessionView, "state">,
): string => {
  switch (session.state) {
    case "live":
      return "This server is holding the session right now: its scope and credential are open, whether or not a turn is running.";
    case "ended":
      return "Ended for good: the session's authority is over and its writes are refused. Sending a message does not reopen it.";
    case "dormant":
      return "This server is not holding the session, and nothing recorded the operator ending it. It may still exist in its harness; sending a message reopens it.";
  }
};

/**
 * The harness a row ran on: its name, and whether this server still runs it.
 *
 * **Stranded is decided against a loaded listing only.** Before the harness listing arrives
 * every instance is merely unknown, and calling a live session's harness "gone" for the
 * length of a round trip would be wrong. A row recorded with no instance has nothing to
 * compare, and is named as unrecorded rather than flagged. The same rule the importer's own
 * picker uses (`App.#indexedSessions`).
 */
export const harnessOf = (
  session: Pick<AgentSessionView, "harnessInstanceId">,
  harnesses: readonly Pick<HarnessInstanceView, "instanceId" | "displayName">[],
  loaded: boolean,
): { readonly name: string; readonly strandedOn: string | undefined } => {
  const id = session.harnessInstanceId;
  if (id === null)
    return { name: "Harness not recorded", strandedOn: undefined };
  const listed = harnesses.find((entry) => entry.instanceId === id);
  return {
    name: listed?.displayName ?? id,
    strandedOn: loaded && listed === undefined ? id : undefined,
  };
};

/** "2 in · 1 out · 1 asset", or null for a kind that derives no tally. */
export const tallySentence = (
  tally: AgentSessionView["tally"],
): string | null =>
  tally === null
    ? null
    : `${String(tally.entriesIn)} in · ${String(tally.entriesOut)} out · ${String(tally.assets)} ${tally.assets === 1 ? "asset" : "assets"}`;

/**
 * The place a row leads to: every row leads somewhere (A7).
 *
 * One function rather than a destination name the component then turns into an address: the
 * href a row carries and the place a click applies are the same answer, and two functions
 * could disagree about which id a kind is addressed by. They are different ids —
 * `sessionId` for an importer session, because the chat is addressed by the conversation;
 * `subjectId` for a goal, because the session is about a goal and the goal is the resource —
 * which is precisely the sort of thing that goes wrong twice if it is decided twice.
 *
 * **A worker attempt opens on its surface** (A7: every session opens there; bug-forge 7,
 * 2026-11-28 — it led nowhere before): its goal's Intents tab with the intent open and the
 * attempt brought into view, ended or running alike. A worker row whose goal is gone carries
 * no goal, and opens the attempt's transcript on its own (`/t/<targetId>/attempts/<id>`), as
 * A7 says of a session whose surface has gone.
 */
export const placeOfSession = (
  session: Pick<
    AgentSessionView,
    | "kind"
    | "sessionId"
    | "subjectId"
    | "goalSessionId"
    | "goalId"
    | "intentId"
    | "roundId"
    | "check"
    | "reportCheck"
  >,
  targetId: string,
): Place => {
  switch (session.kind) {
    case "importer":
      return { kind: "chat", targetId, sessionId: session.sessionId };
    // Both live on their goal's page, each on its own tab (A9); a goal-agent session's row
    // opens the Chat tab on that session (slice 6a), a round's stage its round.
    case "goal":
      return {
        kind: "goal",
        targetId,
        goalId: session.subjectId,
        tab: "chat",
        ...(session.goalSessionId === undefined
          ? {}
          : { session: session.goalSessionId }),
      };
    case "planner":
      return {
        kind: "goal",
        targetId,
        goalId: session.subjectId,
        tab: "planner",
        ...(session.roundId === undefined ? {} : { round: session.roundId }),
      };
    case "worker":
      return session.goalId !== undefined && session.intentId !== undefined
        ? {
            kind: "goal",
            targetId,
            goalId: session.goalId,
            tab: "intents",
            intent: session.intentId,
            attempt: session.subjectId,
          }
        : { kind: "attempt", targetId, attemptId: session.subjectId };
    // A check session has a page of its own (A7 E9, E10), with a link to the attempt it
    // checked. A row that carries no run falls back to that attempt.
    case "triager":
    case "report_reviewer": {
      if (session.check !== undefined)
        return {
          kind: "checkSession",
          targetId,
          check: "triage",
          runId: session.check.runId,
        };
      if (session.reportCheck !== undefined)
        return {
          kind: "checkSession",
          targetId,
          check:
            session.reportCheck.stage === "triage"
              ? "report-triage"
              : "report-review",
          runId: session.reportCheck.runId,
        };
      return session.goalId !== undefined && session.intentId !== undefined
        ? {
            kind: "goal",
            targetId,
            goalId: session.goalId,
            tab: "intents",
            intent: session.intentId,
            attempt: session.subjectId,
          }
        : { kind: "attempt", targetId, attemptId: session.subjectId };
    }
  }
};

/**
 * A check session's second line (findings loop F4, A7 E9): its verdict in the agent's own
 * word — Valid, Dismissed (with which dismissal it was), Couldn't check (with why, and that
 * the intent waits on the operator) — or what it is doing while it runs. Only "couldn't
 * check" is in colour: that intent now waits on the operator. The row never raises Needs
 * you itself; the intent does.
 */
export const checkLine = (
  session: Pick<AgentSessionView, "state" | "check">,
): {
  readonly text: string;
  readonly tone: "muted" | "warning" | "danger";
  readonly mark: "running" | "valid" | "dismissed" | "unchecked";
} => {
  const check = session.check;
  if (check === undefined)
    return { text: "", tone: "muted", mark: "unchecked" };
  const run =
    check.runs > 1
      ? ` · run ${String(check.run)} of ${String(check.runs)}`
      : "";
  if (session.state === "live")
    return {
      // A result's check is said as one (F5 review 1, L1): never by the observation it
      // rests on, which was checked on its own.
      text:
        check.subject === "result"
          ? `Checking the result an attempt ended with against the requests its positives cite${run}`
          : `Checking ${check.observationId ?? "a positive"} against the requests it cites${run}`,
      tone: "muted",
      mark: "running",
    };
  if (check.verdict === "valid")
    return { text: `Valid${run}`, tone: "muted", mark: "valid" };
  if (check.verdict === "dismissed")
    return {
      text: `Dismissed${check.dismissal === null ? "" : ` · ${String(check.dismissal)} of ${String(MAX_TRIAGE_DISMISSALS)}`}${run}`,
      tone: "muted",
      mark: "dismissed",
    };
  const couldnt = `Couldn't check${check.cause === null ? "" : ` · ${TRIAGE_CAUSE_LABELS[check.cause].toLowerCase()}`}`;
  // Only while its claim is still unsettled does this run's row say the operator is
  // waited on (F4 review 1, N4): a later run, or the operator, may have settled it since.
  return check.claimPending
    ? {
        text: `${couldnt} · ${check.unchecked === true ? "left unchecked" : "the intent waits on you"}${run}`,
        tone: check.unchecked === true ? "muted" : "warning",
        mark: "unchecked",
      }
    : {
        text: `${couldnt} · settled since${run}`,
        tone: "muted",
        mark: "unchecked",
      };
};

/**
 * A report check session's second line (findings loop F6b-2, A7 E9): the run's verdict in
 * the agent's own word — Accepted · stored as F-6, Returned · return 1 of 3 with the start
 * of the reviewer's notes, Dismissed · 2 of 3, Valid · sent to review, Couldn't check — or
 * what it is doing while it runs. A run that gave no verdict says so, and whether the
 * report waits on the operator now.
 */
export const reportCheckLine = (
  session: Pick<AgentSessionView, "state" | "reportCheck">,
): {
  readonly text: string;
  readonly tone: "muted" | "warning" | "danger";
  readonly mark: "running" | "valid" | "dismissed" | "unchecked";
} => {
  const check = session.reportCheck;
  if (check === undefined)
    return { text: "", tone: "muted", mark: "unchecked" };
  const run =
    check.runs > 1
      ? ` · run ${String(check.run)} of ${String(check.runs)}`
      : "";
  if (session.state === "live")
    return {
      text:
        check.stage === "review"
          ? `Reviewing ${check.reportId} against its proofs${run}`
          : `Checking ${check.reportId} against the requests it cites${run}`,
      tone: "muted",
      mark: "running",
    };
  const reason = check.reason === null ? "" : firstLine(check.reason);
  switch (check.verdict) {
    case "accepted":
      return {
        text: `Accepted${check.findingId === null ? "" : ` · stored as ${check.findingId}, revision 1`}${run}`,
        tone: "muted",
        mark: "valid",
      };
    case "returned":
      return {
        text: `Returned${reason === "" ? "" : ` · ${reason}`}${returnedCheckWords(check)}${run}`,
        tone: "muted",
        mark: "dismissed",
      };
    case "dismissed":
      return {
        text: `Dismissed${check.count === null ? "" : ` · ${String(check.count)} of ${String(MAX_REPORT_DISMISSALS)}`}${run}`,
        tone: "muted",
        mark: "dismissed",
      };
    case "valid":
      return {
        text: `Valid · sent to review${run}`,
        tone: "muted",
        mark: "valid",
      };
    default: {
      const failed = check.reportState === "review_failed";
      const waits = failed && check.unchecked !== true;
      return {
        text: `${check.verdict === "couldnt_check" ? "Couldn't check" : "No verdict"}${reason === "" ? "" : ` · ${reason}`}${waits ? " · the report waits on you" : failed ? " · the report was left unchecked" : ""}${run}`,
        tone: waits ? "warning" : "muted",
        mark: "unchecked",
      };
    }
  }
};

/** The first line of an agent's reason, cut short for a list row. */
const firstLine = (text: string): string => {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

/** "12 check sessions are hidden." — or null when the toggle hides none (A7 E9). */
export const hiddenChecksLine = (count: number | undefined): string | null =>
  count === undefined || count === 0
    ? null
    : `${String(count)} check ${count === 1 ? "session is" : "sessions are"} hidden.`;

/* ── A7 U8b: the grouped list ─────────────────────────────────────────────── */

/**
 * The session's own name, the bold half of a row's "name · where it lives": the harness's
 * title for an importer session where the page asked for it, else when it started, as the
 * importer's own picker names an untitled one; a goal's or planner's goal; a worker's
 * question.
 */
export const sessionName = (
  session: Pick<AgentSessionView, "kind" | "subject" | "title" | "startedAt">,
): string => {
  if (session.kind !== "importer") return session.subject;
  const title = session.title?.trim() ?? "";
  if (title !== "") return title;
  return `Session ${dayText(session.startedAt)}`;
};

const plural = (count: number, one: string, many: string): string =>
  `${String(count)} ${count === 1 ? one : many}`;

/**
 * One piece of a row's second line: bit's own words, or the agent's (`agent`), which the
 * row draws in an isolate of its own so a bidi control in it stays inside it.
 */
export interface LinePart {
  readonly text: string;
  readonly agent: boolean;
  /** What goes before it on the line: " · ", or "" for the first part; " " to run on. */
  readonly before: string;
}

type Piece = {
  readonly text: string;
  readonly agent: boolean;
  readonly runOn?: true;
};
const theirs = (text: string): Piece => ({ text, agent: true });
/** The agent's words run on from the part before, with a space ("Running Bash"). */
const after = (text: string): Piece => ({ text, agent: true, runOn: true });

/**
 * The row's second line (A7 E1, E5): what a live session is doing or waiting on, or how a
 * finished one ended. `warning` on a waiting row, so the dot is never the only cue;
 * `danger` on a failure, the only outcome in colour. `parts` are the line's pieces, joined
 * by " · " into `text`; the agent's are marked so the row can isolate them.
 *
 * **Every sentence has to be true of the row** (A7 U8b review): "Completed" only for what
 * finished, "a message carries it on" only where the send would take one (`resumable`, the
 * server's answer), and a session this server merely let go is "Not running", not ended.
 */
export const doingLine = (
  session: Pick<
    AgentSessionView,
    | "kind"
    | "state"
    | "detail"
    | "tally"
    | "activity"
    | "waiting"
    | "outcome"
    | "resumable"
  >,
): {
  readonly text: string;
  readonly tone: "muted" | "warning" | "danger";
  readonly parts: readonly LinePart[];
} => {
  const line = (
    tone: "muted" | "warning" | "danger",
    ...pieces: readonly (Piece | string | null)[]
  ) => {
    const parts = pieces
      .filter((piece) => piece !== null)
      .map((piece, index): LinePart => ({
        text: typeof piece === "string" ? piece : piece.text,
        agent: typeof piece !== "string" && piece.agent,
        before:
          index === 0
            ? ""
            : typeof piece !== "string" && piece.runOn === true
              ? " "
              : " · ",
      }));
    return {
      text: parts.map((part) => part.before + part.text).join(""),
      tone,
      parts,
    };
  };
  if (session.waiting !== null) {
    return line("warning", "Waiting on you", theirs(session.waiting));
  }
  const carriesOn = session.resumable ? "a message carries it on" : null;
  if (session.state === "live") {
    const doing = session.activity;
    if (doing === null) {
      return session.kind === "worker" || session.kind === "planner"
        ? line("muted", "Running", "nothing narrated through this server yet")
        : line("muted", "Open", "nothing said since this server took it");
    }
    const calls =
      doing.calls > 0
        ? plural(
            doing.calls,
            doing.running ? "tool call so far" : "tool call in its last turn",
            doing.running ? "tool calls so far" : "tool calls in its last turn",
          )
        : null;
    if (doing.running) {
      // A sub-agent at work is what the turn is doing, whatever the caller last wrote.
      if (doing.subagent !== null) {
        return line("muted", "Sub-agent", theirs(doing.subagent), calls);
      }
      if (doing.text !== null) return line("muted", theirs(doing.text), calls);
      return doing.lastTool === null
        ? line("muted", "Working", calls)
        : line("muted", "Running", after(doing.lastTool), calls);
    }
    // The last turn failed: the harness's sentence, until the next turn starts.
    if (doing.failure !== null) {
      return line("danger", "Last turn failed", theirs(doing.failure));
    }
    return doing.text === null
      ? line("muted", "Idle", calls)
      : line("muted", "Last reply:", after(doing.text), calls);
  }
  const reason =
    session.detail === null ? null : session.detail.replaceAll("_", " ");
  const tally = tallySentence(session.tally);
  const wrote =
    session.tally !== null &&
    session.tally.entriesIn + session.tally.entriesOut + session.tally.assets >
      0;
  switch (session.outcome) {
    case "failed":
      return line(
        "danger",
        "Failed",
        session.kind === "importer"
          ? session.detail === "refused"
            ? "the harness would not take the prompt"
            : session.detail === "process_gone"
              ? "its harness process ended"
              : "the session did not open"
          : // "Failed · failed" says nothing twice.
            reason === "failed"
            ? null
            : reason,
        carriesOn,
      );
    case "unknown":
      // Neither success nor failure: nobody could tell how it ended (`uncertain`).
      return line("muted", "Outcome not known");
    case "empty":
      return session.kind === "planner"
        ? line("muted", "Never ran a planning round")
        : session.kind === "importer"
          ? line("muted", "Ended by you", "wrote nothing")
          : line("muted", "Ended without writing anything");
    case "stopped":
      return session.kind === "importer"
        ? line("muted", "Ended by you", tally)
        : session.kind === "goal"
          ? line("muted", "Stopped", "the goal was abandoned")
          : line("muted", "Stopped", "interrupted");
    case "completed":
      return line(
        "muted",
        "Completed",
        session.kind === "goal" ? "goal met" : null,
        session.kind === "importer" ? tally : null,
        session.kind === "planner" ? reason : null,
      );
    case null:
      // Not ended: this server let it go (a restart, a shutdown, a turn cut short), and
      // where the send would take a message, one carries it on.
      return line(
        "muted",
        "Not running",
        session.kind === "importer" ? (wrote ? tally : "wrote nothing") : null,
        carriesOn,
      );
  }
};

/** A group's label (A7 E1, E5): Active's three, or a day — Today, Yesterday, then a date. */
export const groupLabel = (key: string, now: number): string => {
  if (key === "needs_you") return "Needs you";
  if (key === "running") return "Running";
  if (key === "idle") return "Idle";
  const day = /^day:(\d{4})-(\d{2})-(\d{2})$/u.exec(key);
  if (day === null) return key;
  const [, year, month, date] = day;
  const at = new Date(Number(year), Number(month) - 1, Number(date));
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - at.getTime()) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return at.toLocaleDateString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    ...(at.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }),
  });
};

/**
 * The Last activity column: relative while a session is live ("now", "12 min", "2 h"),
 * a clock time for one that ended today, a date before that.
 */
export const lastActivityLabel = (
  at: number,
  now: number,
  live: boolean,
): string => {
  const ago = Math.max(0, now - at);
  if (live) {
    if (ago < 60_000) return "now";
    if (ago < 3_600_000) return `${String(Math.floor(ago / 60_000))} min`;
    if (ago < 86_400_000) return `${String(Math.floor(ago / 3_600_000))} h`;
  }
  // The app's one date form (bug-forge C2 fix 1, build 3).
  return dayText(at, now);
};

/**
 * The quiet line under a list the Needs you toggle narrowed (A7 E2): how many sessions it
 * hides, by group, so an empty-looking list never reads as a quiet target. Null when it
 * hides none.
 */
export const hiddenLine = (
  hidden: {
    readonly running: number;
    readonly idle: number;
    readonly ended: number;
  },
  tab: "active" | "ended" | "all",
): string | null => {
  const total = hidden.running + hidden.idle + hidden.ended;
  if (total === 0) return null;
  const parts = [
    hidden.running > 0 ? `${String(hidden.running)} running` : null,
    hidden.idle > 0 ? `${String(hidden.idle)} idle` : null,
    hidden.ended > 0 ? `${String(hidden.ended)} ended` : null,
  ].filter((part) => part !== null);
  const what = tab === "active" ? "active sessions" : "sessions";
  return `${String(total)} more ${total === 1 ? what.replace(/s$/u, "") : what} ${total === 1 ? "is" : "are"} hidden by this filter — ${parts.join(", ")}.`;
};

/** "1–25 of 123", with the tab's own word for the waiting-only view (A7 E2). */
export const rangeLabel = (
  page: {
    readonly page: number;
    readonly pageSize: number;
    readonly total: number;
  },
  shown: number,
  waitingOnly: boolean,
): string => {
  const suffix = waitingOnly ? " waiting" : "";
  if (page.total === 0) return `0 of 0${suffix}`;
  const first = (page.page - 1) * page.pageSize + 1;
  return `${String(first)}–${String(first + shown - 1)} of ${String(page.total)}${suffix}`;
};

/**
 * The page numbers a pager shows: all of them up to seven, otherwise the first, the last,
 * and the current one's neighbours, with `null` for a gap ("1 2 3 … 5").
 */
export const pagerPages = (
  page: number,
  pages: number,
): readonly (number | null)[] => {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const keep = new Set([1, 2, pages, page - 1, page, page + 1]);
  const out: (number | null)[] = [];
  for (let each = 1; each <= pages; each += 1) {
    if (keep.has(each)) out.push(each);
    else if (out.at(-1) !== null) out.push(null);
  }
  return out;
};
