/**
 * A goal conversation's prose, replayed from the harness after a reload.
 *
 * Sibling of `plan/roundNarration.ts` and built on the same accepted cost: nothing in this
 * build stores a word of a conversation (`docs/design/goal-and-planner-flow.md` decisions
 * 14 and 15), so the only other copy belongs to the **harness**, and this module asks for
 * it. Claude Code deletes its transcripts after about thirty days; Pi keeps its session
 * files until they are deleted. For an older conversation, *gone* is the normal
 * answer and must read as one rather than as a fault.
 *
 * ## Five answers, and why the extra one exists
 *
 * A round always has a row saying it happened, so `roundNarration.ts` has three ways of
 * being empty. A conversation has a fourth: **nobody has said anything yet**. That is not
 * an absence of prose, it is an absence of a conversation, and a screen that reported it
 * with the harness's "I no longer hold that session" sentence would be telling an operator
 * their first message had been lost.
 *
 * `absent` is therefore its own source, and the four that remain mean exactly what they
 * mean for a round: `harness` with messages, `pending` while a live session has produced
 * nothing yet, `forgotten` for a session the harness will not or cannot answer about, and
 * `none` for a session it still knows and holds nothing under.
 *
 * ## `live` is a separate question from the source
 *
 * Whether **this process** holds the session is orthogonal to whether the harness still has
 * its prose, and the restart case is the pair that proves it: after a restart the recorded
 * session id is ours, Claude Code may still have every word of it on disk, and the
 * credential that let it do anything is gone — so the prose is `harness` and `live` is
 * false. The note is what explains that the conversation cannot be continued and that the
 * next message opens a new one. Collapsing the two would make a readable conversation look
 * resumable.
 *
 * ## The operator's words are kept; this server's framing above them is not
 *
 * A round's replay drops its own prompt whole: it is this server's assembly of the goal
 * briefing, the largest thing on the screen, and never the planner speaking. A
 * conversation's `user` entries are **the operator**, so dropping one would leave the agent
 * answering a question nobody can see — but the *first* of them is not only the operator.
 * The harness stores the opening prompt as one message, and that message is
 * `goalAgentPreamble` (about 2.4 KB of framing) with the operator's sentence at the bottom.
 * Replayed as it is, the preamble was the dominant content of the operator's own chat; a
 * review observed exactly that in the browser.
 *
 * So the framing is trimmed and the words are kept. **There is nothing to guess**: bit wraps
 * every message it sends in a `<bit_message kind="…">` tag and appends the operator's text
 * after the closing tag unaltered (`@bit/prompts`'s `tag.ts`), so `operatorWordsOf` is an
 * exact split however the target has edited the goal agent's text. The importer and round
 * replays recognise bit's messages the same way (goal-loop slice 3).
 *
 * **It is not only the first entry.** A resumed session's first message carries the resume
 * text in its own tag, so a conversation can have framing on several of its `user` entries,
 * which is why {@link FRAMING_NOTE} does not promise that only the first message was
 * trimmed. An entry with no tag is left exactly as it is: a later message travels verbatim
 * and has nothing to remove.
 */
import { Effect, type Duration } from "effect";

import type { GoalConversationView } from "@bit/contracts";

import { SESSION_NOT_FOUND_TAG } from "../harness/agentHarness";
import {
  answerBriefLine,
  openPlannerQuestionsLine,
  bitMessagePieces,
  isBitOnlyKind,
  isFirstFactsTelling,
  operatorWordsOf,
  type BitMessagePiece,
  CRITICAL_OPERATOR_WORDS_PREFIX,
  YOLO_OPERATOR_WORDS_PREFIX,
  restoreTag,
} from "@bit/prompts";
import { CONTINUATION_FIRST_LINE } from "../recovery/continuation";
import type { HarnessResolver } from "../harness/resolver";
import type { MessageEntry } from "../harness/agentHarness";
import { projectReplay } from "../run/liveTranscript";

/** How long the harness is given to answer about one conversation. */
export const GOAL_NARRATION_FETCH_TIMEOUT: Duration.Input = "5 seconds";

/** How many items one conversation's replay answers with before it says it stopped (newest kept). */
export const GOAL_NARRATION_READ_LIMIT = 400;

/** What a goal's recorded session is, as this reader needs it. */
export interface RecordedGoalSession {
  readonly harnessSessionId: string;
  readonly harnessInstanceId: string | null;
}

const empty = (input: {
  readonly targetId: string;
  readonly goalId: string;
  readonly goalSessionId: string | null;
  readonly harnessSessionId: string | null;
  readonly live: boolean;
  readonly source: "pending" | "forgotten" | "none" | "absent";
  readonly note: string;
  readonly at: number;
}): GoalConversationView => ({
  targetId: input.targetId,
  goalId: input.goalId,
  goalSessionId: input.goalSessionId,
  harnessSessionId: input.harnessSessionId,
  live: input.live,
  source: input.source,
  ephemeral: false,
  note: input.note,
  items: [],
  truncated: false,
  // Nothing was left out, because nothing came back. A count here would imply there had
  // been something to count.
  omittedBlank: 0,
  at: input.at,
});

/**
 * What is said when framing was trimmed off one or more of the operator's own messages.
 *
 * Said rather than silent, for the reason every other omission on this shape is counted: a
 * trimmed message looks shorter here than the thing the agent was actually given, and a
 * reader comparing this screen against the harness's own log would otherwise find a message
 * that does not match.
 *
 * **"Your messages", not "your first message".** A resumed conversation carries bit's
 * framing on the first message of each authority period, so the trim can touch several
 * entries — and a sentence naming only the first would be the understatement this note
 * exists to prevent.
 */
const FRAMING_NOTE =
  "Your messages are shown as you wrote them; what this server puts above them for the agent — the opening briefing, and the list of any files you have attached — is not replayed.";

/**
 * A goal-agent session whose transcript the harness no longer has, in one sentence (bug-forge
 * C2 fix 1, L5): the next message reopens it as a fresh conversation (`goalConversation.ts`,
 * "a resume when the harness still holds it, else a fresh one").
 */
const goneNote = (displayName: string): string =>
  `${displayName} no longer has this conversation; your next message starts a new one.`;

/**
 * The sentence appended to every answer about a session this process does not hold: a server
 * before this one opened it, or this one closed it because nobody used it.
 *
 * One string rather than one per source or per reason, because it is the same fact in every
 * case and the operator needs it whether the prose came back or not.
 */
const NOT_HELD_NOTE =
  " This server does not hold this conversation now. Your next message picks it up again if the harness still has it, and starts a new one if not.";

/**
 * One goal conversation's narration, as the harness still has it.
 *
 * Never fails: every way of not having the prose is one of the five sources, with a
 * sentence. A reader of this cannot be made to render an error for a conversation whose
 * words the harness simply deleted.
 */
export const goalConversationNarration = Effect.fnUntraced(function* (input: {
  /**
   * The resolver, as a parameter rather than from the context.
   *
   * `roundNarration.ts`'s reason verbatim: a requirement yielded inside an HTTP handler
   * becomes a per-request requirement of the *route*. `undefined` is a server with no
   * harness configured at all, which is a different answer from a harness that would not
   * answer and is reported as such.
   */
  readonly resolver: HarnessResolver["Service"] | undefined;
  readonly targetId: string;
  readonly goalId: string;
  /** The goal-agent session read (slice 6a), or null when the goal has none yet. */
  readonly goalSessionId: string | null;
  /** The session recorded for this goal, or `undefined` if none ever was. */
  readonly recorded: RecordedGoalSession | undefined;
  /** The session **this process** is holding for this goal, if any. */
  readonly liveSessionId: string | undefined;
  /**
   * The session's own `uploads/` folder, from this server's record of where it runs: only a
   * path line naming a file stored there is replayed as a file (A6 F9).
   */
  readonly uploadsFolder?: string | undefined;
  readonly limit?: number | undefined;
  readonly fetchTimeout?: Duration.Input | undefined;
  /**
   * The goal's planner questions by id (goal-loop slice 4b fix 1, M2): an Answer brief in
   * the transcript is drawn as bit's line naming the question, never as the operator's.
   */
  readonly plannerQuestions?:
    | ReadonlyMap<
        string,
        { readonly number: number; readonly question: string }
      >
    | undefined;
}) {
  const at = Date.now();
  const limit = input.limit ?? GOAL_NARRATION_READ_LIMIT;
  const base = {
    targetId: input.targetId,
    goalId: input.goalId,
    goalSessionId: input.goalSessionId,
    at,
  };

  if (input.recorded === undefined) {
    return empty({
      ...base,
      harnessSessionId: null,
      live: false,
      source: "absent",
      note: "Nobody has talked to this goal's agent yet. Your first message opens the conversation: a session is created for it, in this goal's own directory, with the goal's tools on it.",
    });
  }
  const sessionId = input.recorded.harnessSessionId;
  const live = input.liveSessionId === sessionId;
  const notHeld = live ? "" : NOT_HELD_NOTE;

  if (input.resolver === undefined) {
    return empty({
      ...base,
      harnessSessionId: sessionId,
      live,
      source: "forgotten",
      note: `This server has no agent harness configured, so session ${sessionId} cannot be asked about and no message can be sent.`,
    });
  }

  const resolved = yield* Effect.result(
    input.resolver.resolve(input.recorded.harnessInstanceId ?? undefined),
  );
  if (resolved._tag === "Failure") {
    return empty({
      ...base,
      harnessSessionId: sessionId,
      live,
      source: "forgotten",
      note: `${resolved.failure.message} This conversation's words can only come from the harness, so they are unavailable here. The goal's own record — its intents, its rounds and what they concluded — is unaffected.${notHeld}`,
    });
  }
  // A row naming a *different* instance is foreign and is not asked about at all: the
  // harness we do have would answer a confident "no such session" for a session that may
  // be alive elsewhere. `run/transcript.ts` and `roundNarration.ts` refuse the same
  // inference.
  if (
    input.recorded.harnessInstanceId !== null &&
    resolved.success.instance.instanceId !== input.recorded.harnessInstanceId
  ) {
    return empty({
      ...base,
      harnessSessionId: sessionId,
      live,
      source: "forgotten",
      note: `This conversation ran on harness instance '${input.recorded.harnessInstanceId}', which this server does not configure, so its words cannot be asked for here.${notHeld}`,
    });
  }

  const displayName = resolved.success.instance.displayName;
  const fetched = yield* Effect.result(
    Effect.timeout(
      resolved.success.harness.messages(sessionId, {
        uploadsFolder: input.uploadsFolder,
      }),
      input.fetchTimeout ?? GOAL_NARRATION_FETCH_TIMEOUT,
    ),
  );
  if (fetched._tag === "Failure") {
    const failure = fetched.failure;
    /**
     * "The harness has never heard of this session" and "we could not ask" are told apart
     * and said differently, which is what `SESSION_NOT_FOUND_TAG` is on the seam for. Both
     * are `forgotten` — the prose is not available either way — but an operator reading
     * "deleted after about thirty days" knows there is nothing to wait for, and one reading
     * "did not answer" knows there might be.
     */
    const deleted =
      failure._tag === "HarnessTransportError" &&
      (failure.tag === SESSION_NOT_FOUND_TAG || failure.status === 404);
    return empty({
      ...base,
      harnessSessionId: sessionId,
      live,
      source: "forgotten",
      // One sentence (bug-forge C2 fix 1, L5): the next message reopens a session the
      // harness no longer has as a fresh one, which is all the operator needs to know.
      note: deleted
        ? goneNote(displayName)
        : `${displayName} could not be asked about session ${sessionId} — ${failure.message} This is about reaching the harness, not about the conversation.${notHeld}`,
    });
  }

  if (fetched.success.length === 0) {
    /*
     * A conversation this process does not hold, with nothing under its session, is one
     * whose transcript is gone (bug-forge C2), as an attempt's is: the operator's first
     * message opens every goal-agent session, so a session that ran holds at least that.
     * Claude Code answers a session file it no longer has with no messages rather than
     * not-found, so this is where "gone" is said for it.
     */
    return empty({
      ...base,
      harnessSessionId: sessionId,
      live,
      source: live ? "pending" : "forgotten",
      note: live
        ? `${displayName} holds nothing for this conversation yet. What the agent says will appear here as it says it.`
        : goneNote(displayName),
    });
  }

  /**
   * The framing above each of the operator's messages, taken off before anything else.
   *
   * Before the blanks and before the limit, for `roundNarration.ts`'s reason in the same
   * position: an entry whose text is about to change size should change size before a
   * budget is spent on it. An entry bit did not tag is untouched — every entry but the
   * opener and a resume's first message. See this module's header.
   */
  // `user` entries only, and every tag in one: Claude Code merges sends delivered together
  // into one entry (L9).
  const trimmed = fetched.success.flatMap((entry) =>
    bitAndOperatorEntries(entry, input.plannerQuestions),
  );
  const framingOmitted = trimmed.some(
    (entry, index) => entry.text !== fetched.success[index]?.text,
  );
  /*
   * The conversation as the live stream's own items (A6 F10): the operator's words, the
   * agent's replies, thinking and tool calls with their results. What produced no item at all
   * is counted in `omittedBlank`. Unlike a round's replay, no `user` entry is dropped.
   */
  const { items, blank } = projectReplay({
    entries: trimmed,
    subject: {
      _tag: "goal",
      goalId: input.goalId,
      goalSessionId: input.goalSessionId ?? input.goalId,
    },
    harnessSessionId: sessionId,
    users: "operator",
    fallbackAt: at,
  });
  if (items.length === 0) {
    return {
      targetId: input.targetId,
      goalId: input.goalId,
      goalSessionId: input.goalSessionId,
      harnessSessionId: sessionId,
      live,
      // Still `harness`, not `none`: the harness **does** hold this session and did answer
      // about it. Everything it holds is empty, which is a real state, and reporting it as
      // `none` would collapse it into "the harness held nothing at all".
      source: "harness",
      ephemeral: true,
      note:
        `From ${displayName}, which may delete it. Nothing here can be shown: everything the harness holds for this conversation is ` +
        `${String(blank)} empty ${blank === 1 ? "message" : "messages"}.` +
        (framingOmitted ? ` ${FRAMING_NOTE}` : "") +
        notHeld,
      items: [],
      truncated: false,
      omittedBlank: blank,
      at,
    } satisfies GoalConversationView;
  }

  /**
   * The newest items, not the oldest.
   *
   * The opposite end from a round's replay, and deliberately: a round is read to find out
   * what it concluded, which is at its end, and a long conversation is read to pick up
   * where it left off — which is also at its end. Truncating from the front of a
   * conversation would hand an operator the first forty messages of a hundred and call it a
   * replay.
   */
  const kept = items.length > limit ? items.slice(items.length - limit) : items;
  return {
    targetId: input.targetId,
    goalId: input.goalId,
    goalSessionId: input.goalSessionId,
    harnessSessionId: sessionId,
    live,
    source: "harness",
    ephemeral: true,
    note:
      `From ${displayName}, which may delete it: this build stores no part of a conversation, so what is here lasts exactly as long as the harness keeps it.` +
      (framingOmitted ? ` ${FRAMING_NOTE}` : "") +
      (blank > 0
        ? ` ${String(blank)} empty ${blank === 1 ? "message is" : "messages are"} left out.`
        : "") +
      (kept.length < items.length
        ? ` Shortened to the most recent ${String(kept.length)} items.`
        : "") +
      notHeld,
    items: kept,
    truncated: kept.length < items.length,
    omittedBlank: blank,
    at,
  } satisfies GoalConversationView;
});

/**
 * The first line of the message bit sends a conversation it continues after a restart
 * (`recovery/continuation.ts`'s `continuationMessage`), which goes after the resume tag where
 * the operator's words would: bit's words, never the operator's (slice 4b fix 1, M2). A test
 * holds the two together.
 */
export { CONTINUATION_FIRST_LINE } from "../recovery/continuation";

const QUESTION_ID = /\bpq_[0-9a-f]{26}\b/u;

/**
 * The line a restart's continuation replays as, in the goal chat. It says what the note asks
 * since P4 fix 1 — finish the cut-off request, start nothing new — and not "carry on", which
 * is what the note no longer says (goal port P5, P4 review 2 L3).
 */
export const CONTINUATION_LINE =
  "bit told the goal agent this server had restarted mid-turn and asked it to finish only what you had asked in that turn.";

/**
 * Whether a piece of bit's carries the restart continuation **inside** its tag: since goal
 * port P3 the note goes in the resume tag, and since P4 in the opener's when the session
 * could not be resumed. Bit-only kinds never carry it.
 */
const continuationInside = (piece: BitMessagePiece): boolean =>
  piece.kind === "bit" &&
  !isBitOnlyKind(piece.messageKind) &&
  piece.framing.includes(CONTINUATION_FIRST_LINE);

/**
 * One stored entry as a replay draws it (slice 4b fix 1, M2): bit's framing taken off the
 * operator's words, as before, and **nothing bit wrote under the operator**:
 *
 * - a bit-only message (an Answer brief) is its own line, marked `bit`, in its place;
 * - the restart continuation, which travels where operator words would, is too;
 * - the operator's words, if the entry holds any, stay theirs, with the files and the steer
 *   ids the entry carried.
 *
 * An entry Claude Code merged from several sends can hold both, and is split in its order.
 * An entry with no operator words and nothing bit-only keeps its framing, as before (it is
 * the operator's opening with nothing after it, which bit never sends).
 */
const bitAndOperatorEntries = (
  entry: MessageEntry,
  questions:
    | ReadonlyMap<
        string,
        { readonly number: number; readonly question: string }
      >
    | undefined,
): readonly MessageEntry[] => {
  if (entry.type !== "user" || entry.marker !== undefined) return [entry];
  const message = operatorWordsOf(entry.text);
  const pieces = bitMessagePieces(entry.text);
  const bitOnly = pieces.some(
    (piece) => piece.kind === "bit" && isBitOnlyKind(piece.messageKind),
  );
  const continued = pieces.some(
    (piece) =>
      (piece.kind === "other" &&
        piece.text.trimStart().startsWith(CONTINUATION_FIRST_LINE)) ||
      continuationInside(piece),
  );
  if (message === undefined && !continued) return [entry];
  if (!bitOnly && !continued) {
    return message === undefined
      ? [entry]
      : [{ ...entry, text: message.words ?? message.framing }];
  }
  const out: MessageEntry[] = [];
  /** The entry without what belongs to the operator's first words (files, steer ids). */
  const bare: MessageEntry = {
    type: entry.type,
    text: entry.text,
    error: undefined,
    parts: [],
    model: entry.model,
    at: entry.at,
    ...(entry.endedAt === undefined ? {} : { endedAt: entry.endedAt }),
  };
  let words: string[] = [];
  let wordsTaken = false;
  const flush = () => {
    const text = words.join("\n");
    words = [];
    if (text.trim() === "") return;
    // The entry's files and steer ids are the operator's words', so they go with the first
    // group of them.
    out.push(wordsTaken ? { ...bare, text } : { ...entry, text, parts: [] });
    wordsTaken = true;
  };
  const bitLine = (text: string) => out.push({ ...bare, text, marker: "bit" });
  for (const piece of pieces) {
    if (piece.kind === "other") {
      if (piece.text.trimStart().startsWith(CONTINUATION_FIRST_LINE)) {
        flush();
        bitLine(CONTINUATION_LINE);
      } else words.push(piece.text);
      continue;
    }
    if (!isBitOnlyKind(piece.messageKind)) {
      // The opening or resume text is taken off — unless it carries the continuation inside
      // it (goal port P3/P4), which is bit's line in its place.
      if (continuationInside(piece)) {
        flush();
        bitLine(CONTINUATION_LINE);
      }
      continue;
    }
    flush();
    const id = QUESTION_ID.exec(piece.framing)?.[0];
    bitLine(
      piece.messageKind === "answer-question"
        ? answerBriefLine(id === undefined ? undefined : questions?.get(id))
        : piece.messageKind === "critical-action-answer"
          ? criticalAnswerLine(piece.framing)
          : piece.messageKind === "yolo-answer"
            ? yoloAnswerLine(piece.framing)
            : piece.messageKind === "task-revision"
              ? taskRevisionLine(piece.framing)
              : piece.messageKind === "facts-changed"
                ? isFirstFactsTelling(piece.framing)
                  ? FACTS_FIRST_TOLD_LINE
                  : FACTS_CHANGED_LINE
                : piece.messageKind === "permissions-changed"
                  ? PERMISSIONS_CHANGED_LINE
                  : piece.messageKind === "after-compaction"
                    ? FACTS_AFTER_COMPACTION_LINE
                    : piece.messageKind === "planner-questions"
                      ? openPlannerQuestionsLine(piece.framing)
                      : `bit sent the goal agent a message of its own (${piece.messageKind}).`,
    );
  }
  flush();
  // A `user` entry carries no parts of its own; any the driver gave stay on the last line.
  const last = out.at(-1);
  if (last !== undefined && entry.parts.length > 0)
    out[out.length - 1] = { ...last, parts: entry.parts };
  return out;
};

/**
 * What a goal chat shows for the facts block bit sent ahead of a message (F2 fix 1): one
 * line, never the block — the Facts page is where the operator reads the facts.
 */
export const FACTS_CHANGED_LINE =
  "bit gave the goal agent the target's approved facts as they stand now: they had changed since it was last told them.";

/**
 * What a goal chat shows for the options bit told its agent of ahead of a message (round
 * contexts4): one line. The Scope page and the service's panel hold them.
 */
export const PERMISSIONS_CHANGED_LINE =
  "bit told the goal agent what agents may do with what they reach through in-scope hosts: it was changed since it was last told.";

/** The same for the facts bit re-sent after a compaction (findings loop PC). */
export const FACTS_AFTER_COMPACTION_LINE =
  "bit gave the goal agent the target's approved facts again: its harness had compacted the conversation.";

/**
 * The same line for a session that was never told any facts (F2 review 2, N1) — one opened
 * before bit gave agents facts: nothing had "changed" for it.
 */
export const FACTS_FIRST_TOLD_LINE =
  "bit gave the goal agent the target's approved facts as they stand now: this session was opened before bit told agents any.";

/**
 * What a goal chat shows for the task notice bit sent ahead of a message (slice F fix 1): the
 * goal changed since its agent last read its task, and bit said so with the next message.
 */
const taskRevisionLine = (framing: string): string => {
  const revision = /^Revision (\d+) /.exec(framing.trim())?.[1];
  return revision === undefined
    ? "bit told the goal agent its task has changed since it last read it."
    : `bit told the goal agent its task has changed since it last read it (revision ${revision}).`;
};

/**
 * What a goal chat shows for bit's answer to `request_yolo_mode` (round yolo1): its first
 * line, which says what the operator chose and what came of it, and the operator's own words.
 */
const yoloAnswerLine = (framing: string): string => {
  const lines = framing.trim().split("\n");
  const at = lines.findIndex((line) =>
    line.startsWith(YOLO_OPERATOR_WORDS_PREFIX),
  );
  const line = `bit told the goal agent: ${restoreTag(lines[0]?.trim() ?? "")}`;
  if (at < 0) return line;
  const own = lines
    .slice(at)
    .join("\n")
    .slice(YOLO_OPERATOR_WORDS_PREFIX.length);
  return `${line} Your words: “${restoreTag(own.trim())}”`;
};

/**
 * What a goal chat shows for bit's answer to a critical action (slice 6a): bit's whole
 * answer as bit's line — every line of it before the operator's own words, the action line
 * included (slice 6b, 6a review 5: it showed only the second), or the one line of a
 * withdrawal (`criticalActionAnswerMessage`) — and the operator's own words, from the line
 * that starts with their prefix, as they wrote them: the escaping is for the agent's eyes
 * (fix 2).
 */
const criticalAnswerLine = (framing: string): string => {
  const lines = framing.split("\n");
  const first = lines[0]?.trim() ?? "";
  if (first.startsWith("Your critical action "))
    return `bit told the goal agent: ${restoreTag(first)}`;
  const at = lines.findIndex((line) =>
    line.startsWith(CRITICAL_OPERATOR_WORDS_PREFIX),
  );
  const said = (at < 0 ? lines : lines.slice(0, at))
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ");
  const own =
    at < 0
      ? ""
      : restoreTag(
          lines
            .slice(at)
            .join("\n")
            .slice(CRITICAL_OPERATOR_WORDS_PREFIX.length)
            .trim(),
        );
  const line =
    said === ""
      ? "bit told the goal agent what you chose on its critical action."
      : `bit told the goal agent: ${restoreTag(said)}`;
  return own === "" ? line : `${line} Your words: “${own}”`;
};
