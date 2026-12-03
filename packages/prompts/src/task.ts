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

/* ── What `bit_read_task` returns (bug-forge D) ─────────────────────────────────
 * The task bodies, built here so the server's `taskContent.ts` and Target settings' preview
 * of what bit sends (A10 T6) build the same shape from their own inputs: the server from
 * bit's state, the preview from mock data.
 */

/** A goal as a task names it. */
export interface TaskGoal {
  readonly id: string;
  readonly objective: string | null;
  readonly status: string | null;
}

/** An intent as a task lists it. */
export interface TaskIntent {
  readonly id: string;
  readonly question: string;
  readonly status: string;
  readonly anchored_to: readonly string[];
}

/**
 * What a worker that pulls its observations is told at the top of its task (surface tree
 * ST2): the reads to make before the task's first step. Its system prompt says the same in
 * full (`workerPulledReads`); it is said again here because a weak model that has just read
 * its task works from the task — measured live, Haiku read its task and started on its first
 * step without the reads its instructions asked for. It says to read without `since` this
 * first time (ST2 review 1, L3): a cursor carried over from anywhere would hide what is
 * already there.
 */
export const WORKER_READ_FIRST =
  "bit hands you no earlier observations of this goal: you read them yourself. Before the first step of the task below, for each path in nodes, call read_node_observations(path), then read_ancestor_observations(path) — this first time without since, so you get everything a node holds: a read with a cursor returns only what is new. Your instructions say the rest, under READ WHAT IS ALREADY RECORDED.";

/** A worker's task: its intent, its neighbours and its briefing. */
export const workerTaskBody = (input: {
  readonly goal: TaskGoal;
  readonly intent: TaskIntent | null;
  readonly briefing: string;
  readonly neighbours: readonly TaskIntent[];
  /**
   * Its intent's node paths, when the attempt pulls its observations and the intent names
   * any (surface tree ST2). Absent — pushed, the default — and the task is what it was.
   */
  readonly readFirst?: readonly string[] | undefined;
}) => ({
  role: "worker",
  ...(input.readFirst === undefined || input.readFirst.length === 0
    ? {}
    : { read_first: { what: WORKER_READ_FIRST, nodes: input.readFirst } }),
  goal: input.goal,
  intent: input.intent,
  briefing: input.briefing,
  graph: { neighbours: input.neighbours },
});

/**
 * The butler's task (surface tree ST3b-1): its goal and its inbox, and **no intent list**. It
 * plans nothing, and the workers it may steer or stop are in the inbox with their intents.
 * Leaving the graph out is also what keeps its task at one revision: stopping a worker puts
 * that worker's intent back to open, and a task that listed the intents would then be a new
 * revision the butler had to read before its next call — a round trip its own work caused.
 */
export const butlerTaskBody = (input: {
  readonly goal: TaskGoal;
  readonly roundId: string;
  readonly stage: number;
  readonly briefing: string;
}) => ({
  role: "butler",
  goal: input.goal,
  round: { id: input.roundId, stage: input.stage },
  briefing: input.briefing,
});

/** A planner stage's task: the whole graph's intents and the stage's briefing. */
export const plannerTaskBody = (input: {
  readonly role: "main" | "challenger";
  readonly goal: TaskGoal;
  readonly roundId: string;
  readonly stage: number;
  readonly briefing: string;
  readonly intents: readonly TaskIntent[];
}) => ({
  role: input.role,
  goal: input.goal,
  round: { id: input.roundId, stage: input.stage },
  briefing: input.briefing,
  graph: { intents: input.intents },
});

/** What a goal agent's task says it is for. */
export const GOAL_TASK_BRIEFING =
  "You hold this goal's long view with the operator. Read the record with your tools before you answer; the intents below are where the goal stands now.";

/** A goal agent's task: its goal, and the goal's intents. */
export const goalTaskBody = (input: {
  readonly targetName: string;
  readonly goal: TaskGoal;
  readonly intents: readonly TaskIntent[];
}) => ({
  role: "goal",
  target: input.targetName,
  goal: input.goal,
  briefing: GOAL_TASK_BRIEFING,
  graph: { intents: input.intents },
});

/** `bit_read_task`'s answer as text: what the session reads. */
export const readTaskText = (revision: number, task: unknown): string =>
  JSON.stringify({ revision, task }, null, 2);
