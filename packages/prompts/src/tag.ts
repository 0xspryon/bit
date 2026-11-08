/**
 * The tag round every message bit sends an agent (the operator's decision, slice 3).
 *
 * ## The scheme
 *
 * ```text
 * <bit_message kind="importer.opening">
 * …bit's framing…
 * THE OPERATOR'S MESSAGE FOLLOWS.
 *
 * ----------------------------------------------------------------------
 * </bit_message>
 *
 * …the operator's own words, unaltered…
 * ```
 *
 * - **One tag, `bit_message`, with a `kind` attribute** naming what it is:
 *   `<definition>.<moment>` for an agent definition's text (`importer.opening`,
 *   `goal-agent.resume`), the brief's id for a handoff brief (`planner-round`,
 *   `worker-attempt`), and `planner-steer` for a steer into a running round. The kinds are a
 *   closed list ({@link BIT_MESSAGE_KINDS}), so the attribute never needs escaping.
 * - **The tag holds bit's words only.** When an operator's message travels with the
 *   framing — an opening typed in the composer, a follow-up, the first message after a
 *   restart — it goes **after** the closing tag and a blank line, unaltered, and the framing
 *   inside ends with the line that says so. With no framing at all (a follow-up whose
 *   template is empty), the operator's words go bare and there is no tag.
 * - **The tag sits outside the editable text.** The app writes it round whatever the
 *   template renders, so no edit can break it. Editing a tag by hand in a stored transcript
 *   is the operator's own risk (their decision).
 *
 * ## Why a tag
 *
 * A replay has to tell bit's messages from the operator's: a 3 KB opening replayed into the
 * operator's own chat, or a round's whole briefing replayed into the planner chat, is the
 * failure. Before the tag each surface matched its own text — the round's first sentence, a
 * delimiter line — and a reworded template would have silently broken that. The tag is the
 * one thing every surface recognises ({@link splitBitMessage}), and no template's words
 * take part in it.
 */

/** The tag's name. */
export const BIT_MESSAGE_TAG = "bit_message";

/** Every kind a `bit_message` carries. */
export const BIT_MESSAGE_KINDS = [
  "importer.opening",
  "importer.followUp",
  "importer.resume",
  "goal-agent.opening",
  "goal-agent.resume",
  "planner-round",
  "planner-steer",
  "worker-attempt",
] as const;
export type BitMessageKind = (typeof BIT_MESSAGE_KINDS)[number];

/**
 * The last lines of framing that has an operator's message after it.
 *
 * Downwards, it tells the model plainly which part of its message is a person's. It is the
 * text bit sent above the operator's words before the tag existed, kept word for word.
 */
export const OPERATOR_MESSAGE_FOLLOWS = `THE OPERATOR'S MESSAGE FOLLOWS.\n\n${"-".repeat(70)}`;

const opening = (kind: BitMessageKind): string =>
  `<${BIT_MESSAGE_TAG} kind="${kind}">\n`;
const CLOSING = `\n</${BIT_MESSAGE_TAG}>`;

/**
 * One message as bit sends it: the framing in the tag, and the operator's words after it.
 *
 * `framing` empty and an operator's message given: the message alone, bare — there is
 * nothing of bit's to tag. `framing` empty and no message: an empty string, which no
 * caller sends.
 */
export const wrapBitMessage = (input: {
  readonly kind: BitMessageKind;
  readonly framing: string;
  readonly operatorMessage?: string | undefined;
}): string => {
  if (input.framing === "") return input.operatorMessage ?? "";
  if (input.operatorMessage === undefined)
    return `${opening(input.kind)}${input.framing}${CLOSING}`;
  return `${opening(input.kind)}${input.framing}\n\n${OPERATOR_MESSAGE_FOLLOWS}${CLOSING}\n\n${input.operatorMessage}`;
};

/** A stored message bit wrote, taken apart. */
export interface SplitBitMessage {
  readonly kind: BitMessageKind;
  /** bit's words, inside the tag. */
  readonly framing: string;
  /** The operator's words after the tag, or `undefined` when the whole message is bit's. */
  readonly operatorText: string | undefined;
}

/**
 * A stored message taken apart at the tag, or `undefined` when it is not one bit tagged —
 * an operator's bare message, or an entry from a build before the tag.
 *
 * Exact rather than a guess: the message must **begin** with an opening tag of a known
 * kind, and the framing ends at the **first** closing tag after it. That is safe because
 * what bit puts inside the tag is its own words and values the operator gave (a target's
 * name, a goal's title, page addresses, which cannot hold a newline); a planner round's
 * briefing can hold anything a worker wrote, but nothing follows a round's tag, so where its
 * framing ends changes nothing a replay shows.
 */
export const splitBitMessage = (text: string): SplitBitMessage | undefined => {
  const head = /^<bit_message kind="([A-Za-z.-]+)">\n/.exec(text);
  if (head === null) return undefined;
  const kind = BIT_MESSAGE_KINDS.find((known) => known === head[1]);
  if (kind === undefined) return undefined;
  const start = head[0].length;
  // The framing is never empty, so the closing tag is at least one character in.
  const close = text.indexOf(CLOSING, start);
  if (close < 0) return undefined;
  const framing = text.slice(start, close);
  const rest = text.slice(close + CLOSING.length);
  if (rest === "") return { kind, framing, operatorText: undefined };
  if (!rest.startsWith("\n\n")) return undefined;
  return { kind, framing, operatorText: rest.slice(2) };
};

/** Whether a stored message is one bit tagged as `kind`. */
export const isBitMessage = (text: string, kind?: BitMessageKind): boolean => {
  const split = splitBitMessage(text);
  return split !== undefined && (kind === undefined || split.kind === kind);
};

/**
 * bit's message without the tag: what it said before the tag existed. The framing, and the
 * operator's words below it when there are any. For a golden test, and for a replay that
 * shows a steer's words rather than its envelope.
 */
export const untagged = (text: string): string => {
  const split = splitBitMessage(text);
  if (split === undefined) return text;
  return split.operatorText === undefined
    ? split.framing
    : `${split.framing}\n\n${split.operatorText}`;
};
