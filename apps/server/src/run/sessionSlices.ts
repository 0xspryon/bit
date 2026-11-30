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

/**
 * One attempt's part of its session's entries.
 *
 * - An attempt that **opened** the session (`continues` false): everything before the first
 *   reopened attempt's mark — all of it when none reopened it.
 * - One that **reopened** it: from its own mark to the next attempt's, or to the end. Its mark
 *   missing — its first message never reached the harness (a crash mid-resume) — is no part
 *   at all, never the earlier attempt's.
 */
export const attemptSlice = (
  entries: readonly MessageEntry[],
  attemptId: string,
  continues: boolean,
): readonly MessageEntry[] => {
  const marks = sessionMarks(entries);
  if (!continues) {
    const first = marks.find((mark) => mark.attemptId !== attemptId);
    return first === undefined
      ? entries
      : entries.slice(0, beforeResume(entries, 0, first.index));
  }
  const own = marks.findIndex((mark) => mark.attemptId === attemptId);
  if (own < 0) return [];
  const start = marks[own]?.index ?? entries.length;
  const next = marks[own + 1]?.index;
  return entries.slice(
    start,
    next === undefined ? entries.length : beforeResume(entries, start, next),
  );
};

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
