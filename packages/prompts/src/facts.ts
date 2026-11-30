/**
 * The facts block (findings loop F2): a target's approved facts, in the system prompt of
 * every role but the importer.
 *
 * **In the system prompt, never in a message**: a harness compacts a conversation, and a
 * compaction must not be able to drop or reword a fact. So the block is part of what a
 * session is opened with — a worker's from the facts revision its attempt was stamped with
 * (on a resume and a reopened session too), a planner stage's and the goal agent's from the
 * revision current when the prompt is built.
 *
 * The block is the list, word for word: each fact as the operator approved it, numbered,
 * oldest first so a new fact is added at the end. With none it says so in one sentence.
 *
 * Browser-safe.
 */
import { neutraliseTag } from "./template";

/** The block's first line, so a reader and a test can find it. */
export const FACTS_HEADING = "FACTS ABOUT THIS TARGET";

/** The whole block when the target has no approved fact. */
export const NO_FACTS_SENTENCE =
  "The operator has approved no facts about this target yet.";

const FACTS_INTRO = `The operator approved every fact below. Each is true of this target and
binds you: work from them, do what they say and leave alone what they say not to
touch. Do not spend a test on re-checking one.`;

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

/** The facts block for `facts`, in the order given. */
export const factsBlock = (facts: readonly string[]): string =>
  facts.length === 0
    ? `${FACTS_HEADING}\n\n${NO_FACTS_SENTENCE}`
    : `${FACTS_HEADING}\n\n${FACTS_INTRO}\n\n${facts.map(numbered).join("\n\n")}`;

/** The `facts` locked block, as a template's spec declares it. */
export const FACTS_BLOCK = {
  id: "facts",
  label: "Facts",
  why: "Inserted by the app: the target's approved facts, word for word. A worker gets the set its attempt started with; a planner stage and the goal agent get the current one.",
} as const;

/**
 * Where a recorded system prompt takes its facts (the goal agent's, which is recorded once
 * and reopened later): a line of its own that {@link withFacts} fills at every open, so a
 * session resumed after an approval is opened with the current set.
 */
export const FACTS_SLOT = "{{ B.facts }}";

/**
 * `prompt` with the facts block in place of its {@link FACTS_SLOT}; a prompt recorded
 * before facts existed has no slot and gets the block as its last section.
 */
export const withFacts = (prompt: string, block: string): string =>
  prompt.includes(FACTS_SLOT)
    ? prompt.replace(FACTS_SLOT, () => block)
    : `${prompt.trimEnd()}\n\n${block}`;
