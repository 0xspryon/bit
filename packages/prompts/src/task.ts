/**
 * The task a session reads through `bit_read_task`, and what bit says about it (goal port
 * slice F).
 *
 * A session's system prompt holds its persona and bit's role protocol; its **task** — the
 * intent, the round's briefing, the stage's drafts — is held by bit and read with
 * `bit_read_task`, like system context rather than as a message from the operator. The
 * session's first message is a short tagged trigger pointing at it, and bit refuses the
 * session's bit write tools until it has read the task's current revision: when the task
 * changes in a way that matters to the session, bit sends a short tagged "revision N is out"
 * and the gate closes again. Harness-native tools (a shell, file edits) are not gated.
 *
 * Browser-safe: no imports beyond the contracts.
 */
import { wrapBitMessage, type BitMessageKind } from "./tag";

/** What bit's role protocol says about the task and the gate, for every task role. */
export const TASK_PROTOCOL = `YOUR TASK

bit holds your task: read it with bit_read_task. It returns your goal, your part of the
graph, the briefing for this session, and a revision number. bit refuses your bit tools
that write — recording, saving, sending — until you have read the task's current revision;
reading tools and your own shell and file tools are never held back. When bit tells you a
new revision is out, call bit_read_task again before you write anything more.`;

/** The first message into a session whose task bit holds: a trigger, never the task itself. */
export const taskReadyMessage = (
  kind: BitMessageKind,
  operatorMessage?: string,
): string =>
  wrapBitMessage({
    kind,
    framing:
      "Your task is ready. Read it with bit_read_task before you act: what it returns is your task.",
    operatorMessage,
  });

/** What bit sends when a session's task has a new revision it has not read. */
export const taskRevisionMessage = (revision: number): string =>
  wrapBitMessage({
    kind: "task-revision",
    framing: `Revision ${String(revision)} of your task is out. Read it with bit_read_task before you write anything more: bit refuses your bit write tools until you have.`,
  });

/** The refusal a gated write tool answers with, in the agent's words. */
export const taskUnreadRefusal = (revision: number): string =>
  `Read your task with bit_read_task first: revision ${String(revision)} is the current one and you have not read it. Nothing was written.`;
