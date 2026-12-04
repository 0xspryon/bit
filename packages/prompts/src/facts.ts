/**
 * The facts block (findings loop F2): a target's approved facts, in the system prompt of
 * every role but the importer.
 *
 * **In the system prompt**: a harness compacts a conversation, and a compaction must not be
 * able to drop or reword a fact. So the block is part of what a session is opened with — a
 * worker's from the facts revision its attempt was stamped with (on a resume and a reopened
 * session too), a planner stage's from the revision current when its prompt is built, and
 * the goal agent's from the revision current when its harness session is first opened.
 *
 * **By node** (surface tree ST4): a fact sits on one node of the surface tree, or on the
 * whole target, and holds there and on everything under it — as a constraint does, grouped
 * and printed the same way (`factLines`). A worker is given the facts that reach its
 * intent's nodes, and one line counting those below them ({@link factsBelowLine}); planner
 * stages all of them; the goal agent all but those on a host the scope rules out.
 *
 * **Messages.** A harness does not take a new system prompt into a session it resumes, so a
 * change travels in a message, in bit's own `facts-changed` tag: to a running worker where
 * the fact reaches ({@link workerFactsChangedMessage}, as a constraint's notice), and to the
 * goal agent ahead of its next message ({@link factsChangedMessage}, F2 fix 1).
 *
 * **The contradicted mark** (ST4): a fact a check disagreed with carries the check's attempt
 * and reason on the line after it (`contradictedLine`), until the operator decides.
 *
 * Only the operator writes a fact (surface tree ST3b-2: `register_fact` is gone), so the
 * block points at no tool that writes one: what an agent learns about the target is an
 * observation, and a rule every later worker must follow is a constraint a worker proposes.
 *
 * Browser-safe.
 */
import { factLines, type GivenFact } from "@bit/contracts";

import { wrapBitMessage } from "./tag";
import { neutraliseTag } from "./template";

/** The block's first line, so a reader and a test can find it. */
export const FACTS_HEADING = "FACTS ABOUT THIS TARGET";

/** How the block's message opens for a session that was never told any facts. */
const FACTS_FIRST_TOLD_OPENING =
  "bit now gives every agent the facts the operator approved about this target.";

/** What the block says in place of the list when the target has no approved fact. */
export const NO_FACTS_SENTENCE =
  "The operator has approved no facts about this target yet.";

/** What a worker's block says when facts exist but none reaches its intent's nodes. */
export const NO_FACTS_REACH_SENTENCE =
  "No approved fact reaches the nodes of your intent.";

const FACTS_INTRO = `The operator approved every fact below. Each is true of this target on its
node and everything under it, and binds you: work from them, do what they say and
leave alone what they say not to touch. Do not spend a test on re-checking one.`;

/**
 * The pointer (as the constraints' `constraintsBelowLine`): the facts on nodes below a
 * worker's are counted, not printed, and the read that lists them is named.
 */
export const factsBelowLine = (below: number): string =>
  `${String(below)} approved fact${below === 1 ? " sits" : "s sit"} on nodes below yours and ${below === 1 ? "is" : "are"} not listed here: read_facts(path) lists them. Read it before you touch a node below the ones your intent names.`;

const WORKER_FACTS_READ = `read_facts(path) lists the approved facts on one node, above it and below it;
with no path, all of them. When bit tells you during the attempt that a fact now
applies, changed or no longer applies, that message replaces what this list says
of it.`;

/** What a facts block is built from. */
export interface FactsBlockInput {
  /** The facts, grouped by node in the order given (tree order, the whole target first). */
  readonly given: readonly GivenFact[];
  /**
   * A worker's block (surface tree ST4): how many approved facts sit on nodes below its
   * intent's — the pointer line — and the read that lists them. Absent: a planner's or the
   * goal agent's, which are given every fact.
   */
  readonly below?: number | undefined;
}

/** The facts block: the same for every role, but a worker's pointer and read. */
export const factsBlock = (
  input: FactsBlockInput | readonly GivenFact[],
): string => {
  const { given, below } = Array.isArray(input)
    ? { given: input as readonly GivenFact[], below: undefined }
    : (input as FactsBlockInput);
  const worker = below !== undefined;
  const list =
    given.length === 0
      ? [worker ? NO_FACTS_REACH_SENTENCE : NO_FACTS_SENTENCE]
      : [FACTS_INTRO, factLines(given).map(neutraliseTag).join("\n")];
  return [
    FACTS_HEADING,
    ...list,
    ...(worker && below > 0 ? [factsBelowLine(below)] : []),
    ...(worker && (given.length > 0 || below > 0) ? [WORKER_FACTS_READ] : []),
  ].join("\n\n");
};

/** The `facts` locked block, as a template's spec declares it. */
export const FACTS_BLOCK = {
  id: "facts",
  label: "Facts",
  why: "Inserted by the app: the target's approved facts, word for word, by the node each holds on. A worker gets the ones that reach its intent; a planner stage gets the current set; the goal agent gets the one current when its session is first opened, and a changed set with its next message.",
} as const;

/**
 * What bit puts ahead of the next message into a goal-agent session whose facts are out of
 * date (F2 fix 1): the current block, whole, in a tag of its own. `first` is a session that
 * was never told any (one opened before facts existed).
 */
export const factsChangedMessage = (
  facts: readonly GivenFact[],
  first = false,
): string =>
  wrapBitMessage({
    kind: "facts-changed",
    framing: `${
      first
        ? `${FACTS_FIRST_TOLD_OPENING} This session was opened before it did, so here they are.`
        : "The operator's approved facts about this target changed since you were last told them."
    } The list below is the current one: it replaces every earlier list, the one in your system prompt included.\n\n${factsBlock(facts)}`,
  });

/**
 * Whether a `facts-changed` message's framing is the first telling's (F2 review 2, N1): the
 * session was never told any facts, so nothing "changed" for it. What a transcript reads to
 * word bit's line.
 */
export const isFirstFactsTelling = (framing: string): boolean =>
  framing.trimStart().startsWith(FACTS_FIRST_TOLD_OPENING);

/* ── A running worker (surface tree ST4) ─────────────────────────────────── */

/** How a worker's `facts-changed` message opens, by why it is sent. */
const WORKER_CHANGED_OPENINGS = {
  /** A fact changed while the attempt runs. */
  now: "A fact changed where your intent's nodes are. This message is from bit, not from the operator and not from the planner.",
  /** A session reopened for a new attempt: what changed since its system prompt was built. */
  reopened:
    "The facts that reach your intent's nodes changed since this session's system prompt was built. This message is from bit.",
} as const;

/**
 * What a worker is told when the facts that reach it changed: `lines` are
 * `factChangeLines`' — what now applies, what changed and what no longer applies. In bit's
 * `facts-changed` tag. Empty lines, no message: an empty string.
 */
export const workerFactsChangedMessage = (
  lines: readonly string[],
  why: keyof typeof WORKER_CHANGED_OPENINGS = "now",
): string =>
  lines.length === 0
    ? ""
    : wrapBitMessage({
        kind: "facts-changed",
        framing: [
          WORKER_CHANGED_OPENINGS[why],
          lines.map(neutraliseTag).join("\n"),
          "What is listed here replaces what your instructions' FACTS ABOUT THIS TARGET list says of the same fact: work from a fact that now applies from this message on; one that no longer applies no longer binds you.",
        ].join("\n\n"),
      });

/** The word a fact notice's bubble is led by in the worker transcript, as a constraint's. */
export const FACT_NOTICE_SENDER = "Facts";

/** A fact notice as the worker transcript's bubble draws it: its sender's word and the lines. */
export const factNoticeBubble = (lines: readonly string[]): string =>
  `${FACT_NOTICE_SENDER}: ${lines.map(neutraliseTag).join("\n")}`;

/**
 * The bubble text of a stored worker `facts-changed` message's framing, or `undefined` for a
 * framing this build did not write for a worker (a goal agent's is not one).
 */
export const factNoticeOf = (framing: string): string | undefined => {
  const [opening, lines] = framing.split("\n\n");
  return lines === undefined ||
    !(Object.values(WORKER_CHANGED_OPENINGS) as readonly string[]).includes(
      opening ?? "",
    )
    ? undefined
    : `${FACT_NOTICE_SENDER}: ${lines}`;
};

/**
 * What a worker is told of its facts after a compaction: only what differs from its system
 * prompt's list, which a compaction does not touch.
 */
export const factsAfterCompactionLines = (
  lines: readonly string[],
): readonly string[] =>
  lines.length === 0
    ? []
    : [
        "Your facts changed since your attempt started. What follows replaces what your instructions' FACTS ABOUT THIS TARGET list says of the same fact:",
        ...lines.map(neutraliseTag),
      ];
