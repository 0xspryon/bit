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

/**
 * What bit's role protocol says about the task and the gate. `shellAndFiles`: the role runs
 * with full access on every harness, so it has a shell and file tools of its own, which the
 * gate never holds back; a confined role (butler, challenger) is not told it has them
 * (Follow-ups H review 1, R1-L2).
 */
export const taskProtocol = (shellAndFiles: boolean): string => `YOUR TASK

bit holds your task: read it with bit_read_task. It returns your goal, your part of the
graph, the briefing for this session, and a revision number. bit refuses your bit tools
that write — recording, saving, sending — until you have read the task's current revision;
${shellAndFiles ? "reading tools and your own shell and file tools are" : "its reading tools are"} never held back. When bit tells you a
new revision is out, call bit_read_task again before you write anything more.`;

/** The task protocol of a role with full access: the worker, the main agent, the goal agent. */
export const TASK_PROTOCOL = taskProtocol(true);

/** The first message into a session whose task bit holds: a trigger, never the task itself. */
export const taskReadyMessage = (
  kind: BitMessageKind,
  operatorMessage?: string,
  /**
   * What bit has to tell this session beside its task (findings loop F6c): the verdict on
   * a report of its intent that an earlier worker submitted (`reportVerdictBlock`), after
   * the trigger. bit's own words, already neutralised.
   */
  told?: string,
): string =>
  wrapBitMessage({
    kind,
    framing: `Your task is ready. Read it with bit_read_task before you act: what it returns is your task.${
      told === undefined || told === "" ? "" : `\n\n${told}`
    }`,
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
  /** Who paused it and why, while it is paused: a goal agent's task only. */
  readonly paused?: string;
  /** That YOLO mode is on (round yolo1): a goal agent's task only. */
  readonly yolo?: string;
}

/** An intent as a task lists it. */
export interface TaskIntent {
  readonly id: string;
  readonly question: string;
  readonly status: string;
  readonly anchored_to: readonly string[];
  /**
   * The open question the planner declared the intent for (`addresses_dimension`), with its
   * words: a worker's own intent only, and only when the planner declared one (ST5 F2).
   */
  readonly open_question?: TaskOpenQuestion;
}

/**
 * The open question an intent was created for (ST5 F2): its address, its words, and the
 * one line that says what to do with it. Before this the address appeared only in a read of
 * the anchored observation, so a worker that trusted its task never linked its result to
 * the question (Sonnet 5.5 pushed: 0 of 9).
 */
export interface TaskOpenQuestion {
  readonly address: string;
  readonly question: string;
  readonly rule: string;
}

/** The line beside an intent's open question in a worker's task (ST5 F2). */
export const OPEN_QUESTION_RULE =
  "This intent was created to take on this open question. When an observation you record speaks to it, put this address in record_observation's addresses_dimensions.";

/** An intent's declared open question as its worker's task carries it (ST5 F2). */
export const taskOpenQuestion = (
  address: string,
  question: string,
): TaskOpenQuestion => ({ address, question, rule: OPEN_QUESTION_RULE });

/**
 * A worker's task: its intent, its neighbours and its briefing.
 *
 * The neighbours — the goal's other intents — are one short line each ({@link
 * intentShortLine}), those that name one of its intent's nodes first, then open and recent
 * ones, as many as keep the task whole (ST4b, ST3c review 2 RV2-L3: in full they took a
 * 50-intent goal's task past what Claude Code reads in one piece). `notListed` counts the
 * rest ({@link neighboursLeftOutLine}).
 */
export const workerTaskBody = (input: {
  readonly goal: TaskGoal;
  readonly intent: TaskIntent | null;
  readonly briefing: string;
  readonly neighbours: readonly string[];
  readonly notListed?: number | undefined;
  /** What was reached through the hosts its intent names, a line each (execution contexts). */
  readonly contexts?: readonly string[] | undefined;
}) => ({
  role: "worker",
  goal: input.goal,
  intent: input.intent,
  briefing: input.briefing,
  ...(input.contexts === undefined || input.contexts.length === 0
    ? {}
    : {
        reached_through_your_hosts: {
          about: REACHED_THROUGH_HOSTS_NOTE,
          contexts: input.contexts,
        },
      }),
  graph: {
    neighbours: input.neighbours,
    ...(input.notListed === undefined || input.notListed === 0
      ? {}
      : { not_listed: neighboursLeftOutLine(input.notListed) }),
  },
});

/** What a worker's task says above the contexts behind its intent's hosts. */
export const REACHED_THROUGH_HOSTS_NOTE =
  "Services and files on the target's side that were already reached through the hosts your intent is on. When an observation of yours concerns one, name it by its ctx_… id in connections. This lists only those hosts: your scope block says what you may do with every other one, too.";

/**
 * The line that counts the neighbours a worker's task left out. A worker has no read that
 * lists its goal's intents — they are its orientation, not its work — so the line says that
 * rather than name one (ST4b decision; `read_intent` reads its own intent and the ones its
 * finding intent builds on).
 */
export const neighboursLeftOutLine = (count: number): string =>
  `… ${String(count)} more of this goal's intents ${count === 1 ? "is" : "are"} not listed here, so that this task reaches you in one piece. They are other workers' work, listed for orientation: those on your intent's nodes come first, and no read of yours lists the rest.`;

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

/**
 * A planner stage's task: its goal, its round and the stage's briefing.
 *
 * **No intent list beside the briefing** (ST3c fix 1, RV-9): the briefing lists the goal's
 * intents already, and listing them twice put a realistic goal's task past what Claude Code
 * reads whole. The one list is the briefing's, fitted with its other long lists; the task
 * is one revision for the whole stage, and `list_intents` reads the graph live.
 */
export const plannerTaskBody = (input: {
  readonly role: "main" | "fallback" | "challenger";
  readonly goal: TaskGoal;
  readonly roundId: string;
  readonly stage: number;
  readonly briefing: string;
}) => ({
  role: input.role,
  goal: input.goal,
  round: { id: input.roundId, stage: input.stage },
  briefing: input.briefing,
});

/* ── One short line an intent (ST3c fix 1, RV-9) ───────────────────────────────
 * How an intent is listed where a goal's whole list must fit what an agent reads in one
 * piece: a fitted planner briefing, and a goal agent's task. One line each — id, kind,
 * status, node, the question cut short — open and recent ones first; the full intent is a
 * read away.
 */

/** How long an intent's question may run on its one line. */
export const INTENT_LINE_QUESTION_MAX = 160;

/**
 * The most `bit_read_task`'s text may be for a task cut to fit (ST3c fix 1, RV-9): Claude
 * Code writes a tool answer over 50,000 characters to a file and shows the model a
 * 2,000-character preview of it, so a task is kept a margin below that.
 */
export const TASK_TEXT_MAX_CHARS = 48_000;

/** What an intent's one line is made of. */
export interface IntentLineInput {
  readonly id: string;
  /** `exploration` when absent. */
  readonly kind?: string | undefined;
  /** As the caller words it: a completed-inconclusive one may carry its reason. */
  readonly status: string;
  readonly nodes?: readonly string[] | undefined;
  readonly question: string;
  /** Held open by a positive nobody has checked yet (findings loop F4). */
  readonly heldOpen?: boolean | undefined;
}

/** `text` on one line, cut at a word to `max` characters with an ellipsis. */
export const cutToLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/gu, " ").trim();
  const points = Array.from(line);
  if (points.length <= max) return line;
  const cut = points.slice(0, max).join("");
  const space = cut.lastIndexOf(" ");
  return `${(space > cut.length / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
};

/**
 * `- <id> · <kind> · <status> · <first node (+n more)> · <question, cut>`; the node part
 * only when it names one.
 */
export const intentShortLine = (intent: IntentLineInput): string => {
  const nodes = intent.nodes ?? [];
  const first = nodes[0];
  return [
    `- ${intent.id}`,
    intent.kind ?? "exploration",
    intent.status,
    ...(first === undefined
      ? []
      : [
          nodes.length === 1
            ? first
            : `${first} (+${String(nodes.length - 1)} more)`,
        ]),
    ...(intent.heldOpen === true ? ["held open: triage pending"] : []),
    cutToLine(intent.question, INTENT_LINE_QUESTION_MAX),
  ].join(" · ");
};

/** The statuses whose work is not concluded: listed first. */
const LIVE_INTENT_STATUSES: ReadonlySet<string> = new Set([
  "proposed",
  "open",
  "claimed",
]);

/**
 * Intents in the order a fitted list shows them: open ones (proposed, open, claimed) first,
 * then the rest, newest first within each. `intents` is oldest first, as the store reads it.
 */
export const rankIntents = <T extends { readonly status: string }>(
  intents: readonly T[],
): readonly T[] =>
  intents
    .map((intent, at) => ({ intent, at }))
    .sort(
      (a, b) =>
        Number(LIVE_INTENT_STATUSES.has(b.intent.status)) -
          Number(LIVE_INTENT_STATUSES.has(a.intent.status)) || b.at - a.at,
    )
    .map(({ intent }) => intent);

/**
 * The line that counts the intents a fitted list left out and names the read that lists
 * them, with its arguments (ST4b, item 1: `list_intents` answers in pages), in the words
 * every other cut list uses.
 */
export const intentsLeftOutLine = (count: number): string =>
  `… ${String(count)} more intent${count === 1 ? " is" : "s are"} not listed here, so that this task reaches you in one piece: list_intents lists them with their state, oldest first, a page at a time — call it again with after set to the cursor each page answers until remaining is 0. A planner passes include_finished: true for the finished ones too.`;

/** What a goal agent's task says it is for. */
export const GOAL_TASK_BRIEFING =
  "You hold this goal's long view with the operator. Read the record with your tools before you answer; the intents below are where the goal stands now, one line each, open and recent ones first.";

/**
 * A goal agent's task: its goal, and the goal's intents one line each
 * ({@link intentShortLine}), as many as fit ({@link TASK_TEXT_MAX_CHARS}); `notListed`
 * counts the rest (ST3c fix 1, RV-9).
 */
export const goalTaskBody = (input: {
  readonly targetName: string;
  readonly goal: TaskGoal;
  readonly intents: readonly string[];
  readonly notListed?: number | undefined;
}) => ({
  role: "goal",
  target: input.targetName,
  goal: input.goal,
  briefing: GOAL_TASK_BRIEFING,
  graph: {
    intents: input.intents,
    ...(input.notListed === undefined || input.notListed === 0
      ? {}
      : { not_listed: intentsLeftOutLine(input.notListed) }),
  },
});

/** `bit_read_task`'s answer as text: what the session reads. */
export const readTaskText = (revision: number, task: unknown): string =>
  JSON.stringify({ revision, task }, null, 2);
