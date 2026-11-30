/**
 * One harness session, several attempts (bug-forge C4): each attempt's own part of a session
 * that Resume reopened.
 *
 * Resume reopens a paused attempt's Claude Code or Pi session for a new attempt, so one
 * conversation holds the turns of every attempt that worked in it. Each attempt's page,
 * `read_attempt` and the chain's own reads (the handoff summary, the wind-down answer, the
 * last requests) must see **only that attempt's part**.
 *
 * ## The marks are in the session itself
 *
 * A reopened attempt's first message is bit's `worker-session-resume` message, whose first line
 * names the attempt the session now works as (`resumedSessionText`). That message is where the
 * attempt's part begins, and the next such message — another attempt's — is where it ends. The
 * attempt that opened the session owns everything before the first mark.
 *
 * Kept in the conversation rather than in a table of offsets: the harness's own store is the
 * only copy of the conversation (bit stores none of it), so a mark beside it could only
 * disagree with it. The message is bit's, tagged, and never the operator's or the agent's
 * words, so nothing else can place one.
 *
 * ## A compaction (bug-forge C4 fix 1, M1)
 *
 * A compaction summarises the conversation before it, and Claude Code's own read starts at
 * the summary, so every mark before it leaves that read. Two things keep the split right:
 *
 * - **The whole session is read** (`MessageRead.wholeSession`): Claude Code's every segment,
 *   across its compactions (`claudeWholeSession.ts`); Pi's whole branch, which keeps the
 *   compaction as one entry. Every mark is then in the read, and the compaction's summary
 *   sits where it happened — in the part of the attempt that was running then (or, for a
 *   compaction while none ran, the part of the last one before it), shown as `compacted`.
 * - **A read that is still cut** — it opens at a compaction summary, so marks before it may
 *   be gone — is split by time where its marks cannot: what comes before the read's first
 *   mark belongs to the attempt that ran when the compaction happened, told by the summary's
 *   time against the attempt's own `started_at`/`ended_at`. Migration 0029 lets one session
 *   hold one running attempt at a time, so those windows never overlap. An attempt that ran
 *   before the compaction has no part in such a read, and says it was compacted away, never
 *   that its first message did not arrive.
 */
import {
  bitMessagePieces,
  resumedSessionAttemptOf,
  resumedSessionPreviousOf,
} from "@bit/prompts";

import type { MessageEntry } from "../harness/agentHarness";

/** Where a reopened attempt's part of a session begins: its entry, and the attempt it names. */
export interface SessionMark {
  readonly index: number;
  readonly attemptId: string;
  /**
   * The attempt the session last worked as before it, when the mark says so (bug-forge E):
   * what tells, in a read a compaction cut, an attempt whose first message never reached the
   * session from one whose part was compacted away. Absent from marks written before E.
   */
  readonly previousAttemptId?: string | undefined;
}

/** Every reopened attempt's mark in one session's entries, in order. */
export const sessionMarks = (
  entries: readonly MessageEntry[],
): readonly SessionMark[] =>
  entries.flatMap((entry, index) => {
    if (entry.type !== "user" || entry.marker !== undefined) return [];
    // The resume message opens its query, so it is the entry's first piece: a tool's result
    // that quotes one (read_attempt reading an earlier part) is never a mark.
    const piece = bitMessagePieces(entry.text)[0];
    if (piece?.kind !== "bit" || piece.messageKind !== "worker-session-resume")
      return [];
    const attemptId = resumedSessionAttemptOf(piece.framing);
    if (attemptId === undefined) return [];
    const previousAttemptId = resumedSessionPreviousOf(piece.framing);
    return [
      previousAttemptId === undefined
        ? { index, attemptId }
        : { index, attemptId, previousAttemptId },
    ];
  });

/** The attempt whose part is wanted, as its row has it. */
export interface SliceAttempt {
  readonly id: string;
  /** It reopened an earlier attempt's session (`continues_attempt_id` set). */
  readonly continues: boolean;
  /** Its row's start and end, epoch ms: what splits a read a compaction cut. */
  readonly startedAt?: number | undefined;
  readonly endedAt?: number | null | undefined;
}

/** An attempt row as the slicing reads it. */
export interface SliceRow {
  readonly id: string;
  readonly harness_session_id: string | null;
  readonly continues_attempt_id?: string | null | undefined;
  readonly started_at?: number | undefined;
  readonly ended_at?: number | null | undefined;
}

/** A row as {@link SliceAttempt}. */
export const sliceAttemptOf = (row: SliceRow): SliceAttempt => ({
  id: row.id,
  continues:
    row.continues_attempt_id !== null && row.continues_attempt_id !== undefined,
  startedAt: row.started_at,
  endedAt: row.ended_at,
});

/**
 * The attempts that worked in `row`'s session, from its intent's attempts (a session is only
 * ever reopened on its own intent): what lets a cut read place a compaction made while
 * paused, and tell a killed attempt from a compacted one (bug-forge E, C4 review 2 N4).
 */
export const sessionSiblings = (
  row: SliceRow,
  intentAttempts: readonly SliceRow[],
): readonly SliceAttempt[] =>
  row.harness_session_id === null
    ? [sliceAttemptOf(row)]
    : intentAttempts
        .filter((each) => each.harness_session_id === row.harness_session_id)
        .map(sliceAttemptOf);

/** One attempt's part, and, when it is empty, why. */
export interface AttemptPart {
  readonly entries: readonly MessageEntry[];
  /**
   * Why an attempt has no part: its first message never reached the session (a crash
   * mid-resume), or the read starts at a compaction after its part (`compacted`).
   * `undefined` when it has one, or when an opener's session simply holds nothing.
   */
  readonly missing?: "never_reached" | "compacted";
  /**
   * Its part comes from a read a compaction cut (bug-forge E, C4 review 2 L1): what came
   * before the compaction is not in it, so the part may be only its end.
   */
  readonly partial?: boolean;
}

/**
 * Whether the read opens at a compaction's summary: what came before the compaction is not in
 * it, marks included.
 */
const cutByCompaction = (entries: readonly MessageEntry[]): boolean =>
  entries[0]?.type === "user" && entries[0].marker === "compacted";

/** Whether `at` falls inside the attempt's own run. */
const ranAt = (attempt: SliceAttempt, at: number | undefined): boolean =>
  at !== undefined &&
  attempt.startedAt !== undefined &&
  at >= attempt.startedAt &&
  (attempt.endedAt === null ||
    attempt.endedAt === undefined ||
    at <= attempt.endedAt);

/**
 * Whether the attempt is the one a compaction at `at` falls to when no attempt ran then
 * (bug-forge E, C4 review 2 N4): a compaction made while paused belongs to the last attempt
 * that ended before it, as the whole read places it. Needs the session's other attempts.
 */
const lastEndedBefore = (
  attempt: SliceAttempt,
  at: number | undefined,
  marks: readonly SessionMark[],
  siblings: readonly SliceAttempt[] | undefined,
): boolean => {
  if (at === undefined || siblings === undefined) return false;
  const all = siblings.some((each) => each.id === attempt.id)
    ? siblings
    : [...siblings, attempt];
  if (all.some((each) => ranAt(each, at))) return false;
  // An attempt whose message never reached the session has no part to hold it.
  const before = all.filter(
    (each) =>
      each.endedAt !== null &&
      each.endedAt !== undefined &&
      each.endedAt <= at &&
      !neverReached(each, marks, all),
  );
  const last = before.reduce<SliceAttempt | undefined>(
    (best, each) =>
      best === undefined || (each.endedAt ?? 0) > (best.endedAt ?? 0)
        ? each
        : best,
    undefined,
  );
  return last?.id === attempt.id;
};

/**
 * Whether a reopened attempt with no mark in a cut read never reached the session rather than
 * being compacted away (N4): a later attempt's mark in the read says which attempt the session
 * last worked as, and it is one that started before this one — so this one's first message
 * never arrived. Without such a mark, it was compacted away.
 */
const neverReached = (
  attempt: SliceAttempt,
  marks: readonly SessionMark[],
  siblings: readonly SliceAttempt[] | undefined,
): boolean => {
  if (!attempt.continues || siblings === undefined) return false;
  const started = (id: string) =>
    siblings.find((each) => each.id === id)?.startedAt;
  const mine = attempt.startedAt;
  if (mine === undefined) return false;
  return marks.some((mark) => {
    const later = started(mark.attemptId);
    const previous =
      mark.previousAttemptId === undefined
        ? undefined
        : started(mark.previousAttemptId);
    return (
      later !== undefined &&
      later > mine &&
      mark.previousAttemptId !== undefined &&
      mark.previousAttemptId !== attempt.id &&
      previous !== undefined &&
      previous < mine
    );
  });
};

/**
 * One attempt's part of its session's entries.
 *
 * - An attempt that **opened** the session: everything before the first reopened attempt's
 *   mark — all of it when none reopened it.
 * - One that **reopened** it: from its own mark to the next attempt's, or to the end. Its mark
 *   missing — its first message never reached the harness (a crash mid-resume) — is no part
 *   at all, never the earlier attempt's.
 * - In a read a compaction cut ({@link cutByCompaction}): an attempt whose mark is in it keeps
 *   its part as above. What precedes the first mark — the summary and what followed it — is
 *   the part of the attempt that ran when the compaction happened, by time, or, when none ran
 *   then and the session's other attempts are given (`siblings`), of the last one that ended
 *   before it. Any other attempt without a mark in the read has no part in it: `compacted`,
 *   or `never_reached` when a later mark says the session skipped it.
 *
 * Claude Code's own `<synthetic>` replies where a part ends — before the next attempt's mark,
 * or before a compaction made while paused — are nobody's and are left out.
 */
export const attemptPart = (
  entries: readonly MessageEntry[],
  attempt: SliceAttempt,
  siblings?: readonly SliceAttempt[],
): AttemptPart => {
  const marks = sessionMarks(entries);
  const own = attempt.continues
    ? marks.findIndex((mark) => mark.attemptId === attempt.id)
    : -1;
  if (own >= 0) {
    const start = marks[own]?.index ?? entries.length;
    const next = marks[own + 1]?.index;
    return {
      entries: withoutSyntheticBeforeCompaction(
        entries.slice(
          start,
          next === undefined
            ? entries.length
            : beforeResume(entries, start, next),
        ),
      ),
    };
  }
  // Before the first mark that is not its own: the opener's, or a cut read's head.
  const first = marks.find((mark) => mark.attemptId !== attempt.id);
  const head = (): readonly MessageEntry[] =>
    withoutSyntheticBeforeCompaction(
      first === undefined
        ? entries
        : entries.slice(0, beforeResume(entries, 0, first.index)),
    );
  if (cutByCompaction(entries)) {
    const at = entries[0]?.at;
    if (ranAt(attempt, at) || lastEndedBefore(attempt, at, marks, siblings))
      return { entries: head(), partial: true };
    return {
      entries: [],
      missing: neverReached(attempt, marks, siblings)
        ? "never_reached"
        : "compacted",
    };
  }
  if (attempt.continues) return { entries: [], missing: "never_reached" };
  return { entries: head() };
};

/** {@link attemptPart}'s entries alone. */
export const attemptSlice = (
  entries: readonly MessageEntry[],
  attemptId: string,
  continues: boolean,
): readonly MessageEntry[] =>
  attemptPart(entries, { id: attemptId, continues }).entries;

/** What Claude Code calls the model of a reply it wrote itself rather than asked one for. */
const SYNTHETIC_MODEL = "<synthetic>";

const isSynthetic = (entry: MessageEntry | undefined): boolean =>
  entry?.type === "assistant" && entry.model === SYNTHETIC_MODEL;

/**
 * A part without the `<synthetic>` replies just before a compaction (bug-forge E, C4 review 2
 * N1): a `/compact` while paused resumes the cut turn first, and Claude Code answers it itself
 * ("No response requested.") — no worker said it. Elsewhere a `<synthetic>` reply (an API
 * error the CLI reports) is kept.
 */
const withoutSyntheticBeforeCompaction = (
  entries: readonly MessageEntry[],
): readonly MessageEntry[] =>
  entries.filter((entry, index) => {
    if (!isSynthetic(entry)) return true;
    let next = index + 1;
    while (isSynthetic(entries[next])) next += 1;
    const after = entries[next];
    return !(after?.type === "user" && after.marker === "compacted");
  });

/**
 * Where a part ends before the next attempt's mark (measured live, bug-forge C4): resuming a
 * session whose last turn was cut off, Claude Code first writes a reply of its own — "No
 * response requested.", model `<synthetic>` — just before the resume message. Neither worker
 * said it, and the paused attempt's part ends where it paused, so it belongs to no part.
 */
const beforeResume = (
  entries: readonly MessageEntry[],
  start: number,
  mark: number,
): number => {
  let end = mark;
  while (end > start && isSynthetic(entries[end - 1])) end -= 1;
  return end;
};
