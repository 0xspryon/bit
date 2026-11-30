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
import { bitMessagePieces, resumedSessionAttemptOf } from "@bit/prompts";

import type { MessageEntry } from "../harness/agentHarness";

/** Where a reopened attempt's part of a session begins: its entry, and the attempt it names. */
export interface SessionMark {
  readonly index: number;
  readonly attemptId: string;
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
    return attemptId === undefined ? [] : [{ index, attemptId }];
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

/** One attempt's part, and, when it is empty, why. */
export interface AttemptPart {
  readonly entries: readonly MessageEntry[];
  /**
   * Why an attempt has no part: its first message never reached the session (a crash
   * mid-resume), or the read starts at a compaction after its part (`compacted`).
   * `undefined` when it has one, or when an opener's session simply holds nothing.
   */
  readonly missing?: "never_reached" | "compacted";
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
 * One attempt's part of its session's entries.
 *
 * - An attempt that **opened** the session: everything before the first reopened attempt's
 *   mark — all of it when none reopened it.
 * - One that **reopened** it: from its own mark to the next attempt's, or to the end. Its mark
 *   missing — its first message never reached the harness (a crash mid-resume) — is no part
 *   at all, never the earlier attempt's.
 * - In a read a compaction cut ({@link cutByCompaction}): an attempt whose mark is in it keeps
 *   its part as above. What precedes the first mark — the summary and what followed it — is
 *   the part of the attempt that ran when the compaction happened, by time; any other attempt
 *   without a mark in the read has no part in it, `compacted`.
 */
export const attemptPart = (
  entries: readonly MessageEntry[],
  attempt: SliceAttempt,
): AttemptPart => {
  const marks = sessionMarks(entries);
  const own = attempt.continues
    ? marks.findIndex((mark) => mark.attemptId === attempt.id)
    : -1;
  if (own >= 0) {
    const start = marks[own]?.index ?? entries.length;
    const next = marks[own + 1]?.index;
    return {
      entries: entries.slice(
        start,
        next === undefined
          ? entries.length
          : beforeResume(entries, start, next),
      ),
    };
  }
  // Before the first mark that is not its own: the opener's, or a cut read's head.
  const first = marks.find((mark) => mark.attemptId !== attempt.id);
  const head = (): readonly MessageEntry[] =>
    first === undefined
      ? entries
      : entries.slice(0, beforeResume(entries, 0, first.index));
  if (cutByCompaction(entries)) {
    return ranAt(attempt, entries[0]?.at)
      ? { entries: head() }
      : { entries: [], missing: "compacted" };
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
  while (
    end > start &&
    entries[end - 1]?.type === "assistant" &&
    entries[end - 1]?.model === SYNTHETIC_MODEL
  )
    end -= 1;
  return end;
};
