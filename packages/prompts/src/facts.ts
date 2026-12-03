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
 * **One exception, the goal agent** (F2 fix 1): its session lives across changes of the
 * set, and a harness does not take a new system prompt into a session it resumes (measured
 * on Claude Code). So when the set changed since a goal-agent session was last told it, the
 * current block goes ahead of the next message into that session, in bit's own tag
 * ({@link factsChangedMessage}). That is the one place facts travel in a message.
 *
 * The block is the list, word for word: each fact as the operator approved it, numbered,
 * oldest first so a new fact is added at the end. With none it says so in one sentence. It
 * ends with one sentence on saving a new fact for every role that has `register_fact`; the
 * butler, which is given the block and has no such tool, gets it without that sentence.
 *
 * Browser-safe.
 */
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

const FACTS_INTRO = `The operator approved every fact below. Each is true of this target and
binds you: work from them, do what they say and leave alone what they say not to
touch. Do not spend a test on re-checking one.`;

/**
 * The block's last sentence (F2 fix 1): what to do with something worth every agent's
 * knowing. `register_fact`'s own description says what is and is not worth storing.
 */
export const SAVE_A_FACT_SENTENCE = `When you learn something every agent working this target should know — a rate limit,
an account detail, a host that is out of scope, a quirk that cost you time — save it with
register_fact.`;

/** One fact as a numbered paragraph; its own later lines sit under its first. */
const numbered = (body: string, index: number): string => {
  const mark = `${String(index + 1)}. `;
  return neutraliseTag(body.trim())
    .split("\n")
    .map((line, at) =>
      at === 0 ? `${mark}${line}` : `${" ".repeat(mark.length)}${line}`,
    )
    .join("\n");
};

/**
 * The facts block for `facts`, in the order given. `saves: false` leaves the last sentence
 * out, for a role that is told the facts and has no `register_fact` (the butler, surface
 * tree ST3b-1): it must not be pointed at a tool it does not have.
 */
export const factsBlock = (
  facts: readonly string[],
  options: { readonly saves?: boolean } = {},
): string =>
  [
    FACTS_HEADING,
    ...(facts.length === 0
      ? [NO_FACTS_SENTENCE]
      : [FACTS_INTRO, facts.map(numbered).join("\n\n")]),
    ...(options.saves === false ? [] : [SAVE_A_FACT_SENTENCE]),
  ].join("\n\n");

/** The `facts` locked block, as a template's spec declares it. */
export const FACTS_BLOCK = {
  id: "facts",
  label: "Facts",
  why: "Inserted by the app: the target's approved facts, word for word. A worker gets the set its attempt started with; a planner stage gets the current one; the goal agent gets the one current when its session is first opened, and a changed set with its next message.",
} as const;

/**
 * What bit puts ahead of the next message into a goal-agent session whose facts are out of
 * date (F2 fix 1): the current block, whole, in a tag of its own. `first` is a session that
 * was never told any (one opened before facts existed).
 */
export const factsChangedMessage = (
  facts: readonly string[],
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
