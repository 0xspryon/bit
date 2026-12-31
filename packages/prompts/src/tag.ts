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
 *   `worker-attempt`), `planner-challenger` for a challenger stage's message, `planner-butler` for the butler stage's, and `planner-steer` for a steer into a running round. The kinds are a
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
  "planner-challenger",
  "planner-steer",
  "worker-attempt",
  "answer-question",
  "worker-handoff",
  "handoff-summary-request",
  "attempt-steer",
  "goal-agent-message",
  "critical-action-answer",
  "task-revision",
  "attempt-stop",
  "wind-down-request",
  "worker-resume",
  "end-attempt-reminder",
  "operator-message",
  "worker-session-resume",
  "facts-changed",
  // The one claim a triager checks (findings loop F4): its session's only message.
  "triage-claim",
  // What a session is sent after its harness compacted it (findings loop PC).
  "after-compaction",
  // The butler stage's message (surface tree ST3b-1): a round's housekeeping stage.
  "planner-butler",
  // The fallback main agent's message (round fallback1).
  "planner-fallback",
  // The one run a main agent evaluator reads (round fallback1): its session's only message.
  "main-evaluation",
  // The one run a worker evaluator reads (round workerfb1): its session's only message.
  "worker-evaluation",
  // A constraint was approved, edited, moved or retired where a session works (ST3b-2).
  "constraints-changed",
  // The one report a report reviewer checks (findings loop F6b): its session's only message.
  "report-review",
  // F6b's verdict notice. Nothing sends it since F6c; kept because bit replays pre-F6c
  // transcripts from the harness's store, where no migration reaches, and an unknown kind
  // would draw bit's line as the operator's words.
  "report-verdict-notice",
  // The goal's open planner questions, ahead of an operator's message to the goal agent
  // (round uata, UAT item 4).
  "planner-questions",
  // What agents may do with a service reached through an in-scope host was set (contexts4).
  "permissions-changed",
  // What the operator answered to the goal agent's request_yolo_mode (round yolo1).
  "yolo-answer",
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
 * The kinds whose whole message is bit's: nothing of the operator's ever follows the tag.
 * Their framing ends at the **last** closing tag, which must end the message.
 */
const BIT_ONLY_KINDS: ReadonlySet<BitMessageKind> = new Set([
  "planner-round",
  "planner-challenger",
  "planner-steer",
  "worker-attempt",
  "answer-question",
  "worker-handoff",
  "handoff-summary-request",
  "attempt-steer",
  "goal-agent-message",
  "critical-action-answer",
  "task-revision",
  "attempt-stop",
  "wind-down-request",
  "worker-resume",
  "end-attempt-reminder",
  "worker-session-resume",
  "facts-changed",
  "triage-claim",
  "after-compaction",
  "constraints-changed",
  "planner-butler",
  "planner-fallback",
  "main-evaluation",
  "worker-evaluation",
  "report-review",
  "report-verdict-notice",
  "planner-questions",
  "permissions-changed",
  "yolo-answer",
]);

/**
 * Whether a kind's whole message is bit's — nothing of the operator's follows it — so a
 * replay must never draw it as the operator's words (slice 4b fix 1, M2).
 */
export const isBitOnlyKind = (kind: BitMessageKind): boolean =>
  BIT_ONLY_KINDS.has(kind);

const OPENING = /^<bit_message kind="([A-Za-z.-]+)">\n/;

const knownKind = (kind: string | undefined): BitMessageKind | undefined =>
  BIT_MESSAGE_KINDS.find((known) => known === kind);

/**
 * A stored message taken apart at the tag, or `undefined` when it is not one bit tagged —
 * an operator's bare message, or an entry from a build before the tag.
 *
 * Exact rather than a guess, and it does not rely on what is inside the tag being harmless:
 *
 * - The message must **begin** with an opening tag of a known kind.
 * - **Every value bit puts inside a tag has the tag neutralised** (`neutraliseTag`: a worker's
 *   briefing text, a goal agent's directive, a planner's question, a continuation note, a
 *   goal's title), and an operator's saved template may not spell it at all (`validate`'s
 *   `reserved_tag`). So the only closing tag inside bit's words is the one bit wrote.
 * - For a kind that never carries an operator's words ({@link BIT_ONLY_KINDS}) the framing
 *   runs to the **last** closing tag, which must end the message: even a value that somehow
 *   slipped a closing tag through cannot end a round's prompt early.
 * - For a kind that does, the framing ends at the **first** closing tag, because what follows
 *   it is the operator's own words, unaltered and unescaped — they may contain anything,
 *   including the tag, and it changes nothing about where bit's words end.
 */
export const splitBitMessage = (text: string): SplitBitMessage | undefined => {
  const head = OPENING.exec(text);
  if (head === null) return undefined;
  const kind = knownKind(head[1]);
  if (kind === undefined) return undefined;
  const start = head[0].length;
  if (BIT_ONLY_KINDS.has(kind)) {
    if (!text.endsWith(CLOSING)) return undefined;
    const close = text.length - CLOSING.length;
    if (close < start - 1) return undefined;
    return { kind, framing: text.slice(start, close), operatorText: undefined };
  }
  // The framing is never empty, so the closing tag is at least one character in.
  const close = text.indexOf(CLOSING, start);
  if (close < 0) return undefined;
  const framing = text.slice(start, close);
  const rest = text.slice(close + CLOSING.length);
  if (rest === "") return { kind, framing, operatorText: undefined };
  if (!rest.startsWith("\n\n")) return undefined;
  return { kind, framing, operatorText: rest.slice(2) };
};

/** One piece of a stored entry: bit's tagged words, or words that are not bit's. */
export type BitMessagePiece =
  | {
      readonly kind: "bit";
      readonly messageKind: BitMessageKind;
      readonly framing: string;
    }
  | { readonly kind: "other"; readonly text: string };

const OPENING_ANYWHERE = /(?:^|\n)<bit_message kind="([A-Za-z.-]+)">\n/g;

/**
 * A stored entry taken apart into bit's tagged messages and everything else, in order.
 *
 * One entry can hold several sends: Claude Code merges messages delivered together — a Send
 * now and the queued ones behind it — into **one** `user` entry joined by a newline (A6). A
 * merged entry of two tagged follow-ups reads `<tag>…</tag>\n\nfirst\n<tag>…</tag>\n\nsecond`,
 * and every tag in it is bit's, not only the first. bit writes one such entry itself: Answer
 * on a goal with no chat opens a session with the opening and the brief, `<tag>…</tag>\n\n<tag>…`.
 * So a tag is recognised wherever it
 * starts a line; its framing ends at its closing tag (the last one before the next tag or the
 * end, for a bit-only kind); and the blank line after it, and the newline that joined the
 * next send, belong to the join rather than to anybody's words.
 *
 * An entry with no tag in it is one `other` piece. Callers pass `user` entries only: an
 * assistant quoting a tag back is not bit speaking.
 */
export const bitMessagePieces = (text: string): readonly BitMessagePiece[] => {
  const pieces: BitMessagePiece[] = [];
  const pushOther = (value: string) => {
    if (value !== "") pieces.push({ kind: "other", text: value });
  };
  let at = 0;
  while (at <= text.length) {
    // From the newline before `at` when there is one: the blank line after the last piece
    // was taken as the join's, and its second newline is also the one a tag that starts the
    // next line is found by. Two sends bit writes as one entry (an opening and Answer's
    // brief, `<tag>…</tag>\n\n<tag>…`) are found that way (goal port P4 review, M1).
    OPENING_ANYWHERE.lastIndex = at > 0 && text[at - 1] === "\n" ? at - 1 : at;
    let match: RegExpExecArray | null = null;
    for (
      let found = OPENING_ANYWHERE.exec(text);
      found !== null;
      found = OPENING_ANYWHERE.exec(text)
    ) {
      if (knownKind(found[1]) !== undefined) {
        match = found;
        break;
      }
    }
    if (match === null) {
      pushOther(text.slice(at));
      break;
    }
    const lineStart = match[0].startsWith("\n") ? match.index + 1 : match.index;
    // The newline that joined this send to the one before is the join's, not its words.
    pushOther(text.slice(at, match.index));
    const kind = knownKind(match[1]) as BitMessageKind;
    const start = match.index + match[0].length;
    // Where the next tag starts, so a bit-only kind's last closing tag is its own.
    OPENING_ANYWHERE.lastIndex = start;
    let nextTag = text.length;
    for (
      let found = OPENING_ANYWHERE.exec(text);
      found !== null;
      found = OPENING_ANYWHERE.exec(text)
    ) {
      if (knownKind(found[1]) !== undefined) {
        nextTag = found.index;
        break;
      }
    }
    const close = BIT_ONLY_KINDS.has(kind)
      ? text.lastIndexOf(CLOSING, nextTag - CLOSING.length)
      : text.indexOf(CLOSING, start - 1);
    if (close < start - 1) {
      // An opening with no closing tag: not bit's shape, so nothing is taken off.
      pushOther(text.slice(lineStart));
      break;
    }
    pieces.push({
      kind: "bit",
      messageKind: kind,
      framing: text.slice(start, Math.max(close, start)),
    });
    at = close + CLOSING.length;
    if (text.startsWith("\n\n", at)) at += 2;
    // A bit-only message has no operator's words of its own, so a single newline after its
    // closing tag is the join Claude Code put between two sends merged into one entry
    // (slice 4b L1): it belongs to the join, not to the words that follow.
    else if (
      BIT_ONLY_KINDS.has(kind) &&
      text.startsWith("\n", at) &&
      !text.startsWith(`\n<${BIT_MESSAGE_TAG} kind=`, at)
    )
      at += 1;
    if (at >= text.length) break;
  }
  return pieces;
};

/**
 * What a replay shows of one stored `user` entry: the words that are not bit's, joined as the
 * harness joined them, or `undefined` when bit tagged nothing in it (show it as it is).
 * `framingOnly` is bit's framing, untagged, for an entry that is nothing but bit's words.
 */
export const operatorWordsOf = (
  text: string,
):
  | {
      readonly words: string | undefined;
      readonly framing: string;
      readonly kinds: readonly BitMessageKind[];
    }
  | undefined => {
  const pieces = bitMessagePieces(text);
  const bits = pieces.flatMap((piece) => (piece.kind === "bit" ? [piece] : []));
  if (bits.length === 0) return undefined;
  const others = pieces.flatMap((piece) =>
    piece.kind === "other" ? [piece.text] : [],
  );
  return {
    words: others.length === 0 ? undefined : others.join("\n"),
    framing: bits.map((piece) => piece.framing).join("\n"),
    kinds: bits.map((piece) => piece.messageKind),
  };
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
