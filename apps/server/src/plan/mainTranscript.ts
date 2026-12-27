/**
 * The transcript of an agent that planned a round, as two readers get it (round fallback1).
 *
 * - **The fallback** reads the main agent's the way bit's other agents read one
 *   ({@link mainTranscriptLines}): the lines `read_attempt` shows a worker, with three
 *   differences. A refusal or an error is a line where it happened, since that is what it
 *   looks for. A steer's words are quoted: it carries on the work the steer was for. And a
 *   reply is quoted much longer, because a refusal can be the last sentence of a long one.
 *   bit's own messages are named and not quoted: it was given the same task itself.
 * - **The evaluator** reads it whole ({@link evaluatedTranscript}): everything the agent was
 *   sent, wrote, called and got back, uncut. It is given nothing else, so what bit sent has
 *   to be in there: its facts and scope are in the system prompt. Pi keeps that prompt in
 *   its session file. Claude Code leaves it out, so there the message bit stored on the
 *   stage's row goes first. The harness's own file is only read.
 *
 * Both have the stops bit saw live put in by time: Claude Code does not store the message
 * of an answer that was stopped at once, so its transcript jumps from the question to the
 * retry; the stage's row holds each stop (`round_stages.safety_stops`).
 */
import type { SafetyStop } from "@bit/contracts";
import {
  bitMessagePieces,
  neutraliseTag,
  splitBitMessage,
  type TranscriptGiven,
} from "@bit/prompts";
import { Effect } from "effect";

import type { MessageEntry } from "../harness/agentHarness";
import type { HarnessResolver } from "../harness/resolver";
import type { StoredStage } from "../persistence/chainStore";
import {
  safetyStopLine,
  transcriptLines,
  type TranscriptReader,
} from "../run/workerChain";

const FALLBACKS_TRANSCRIPT: TranscriptReader = {
  wordsMax: 12_000,
  ends: true,
  steers: true,
};

/** How far apart a stop's time on its row and in the transcript may be and still be one. */
const SAME_STOP_MS = 15_000;

/** A session's messages in lines, with the stops its harness did not store put in by time. */
const linesWithStops = (
  entries: readonly MessageEntry[],
  stops: readonly SafetyStop[],
  linesOf: (entry: MessageEntry) => readonly string[],
): readonly string[] => {
  const left = [...stops].sort((a, b) => a.at - b.at);
  for (const entry of entries) {
    if (entry.safetyStop === undefined) continue;
    const same = left.findIndex(
      (stop) =>
        entry.at === undefined || Math.abs(stop.at - entry.at) <= SAME_STOP_MS,
    );
    if (same !== -1) left.splice(same, 1);
  }
  const lines: string[] = [];
  for (const entry of entries) {
    const at = entry.at;
    if (at !== undefined)
      while (left[0] !== undefined && left[0].at < at)
        lines.push(safetyStopLine(left.shift()?.words ?? ""));
    lines.push(...linesOf(entry));
  }
  lines.push(...left.map((stop) => safetyStopLine(stop.words)));
  return lines;
};

/** The main agent's session as its fallback reads it. */
export const mainTranscriptLines = (
  entries: readonly MessageEntry[],
  stops: readonly SafetyStop[],
): readonly string[] =>
  linesWithStops(entries, stops, (entry) =>
    transcriptLines(entry, FALLBACKS_TRANSCRIPT),
  );

/**
 * One part of a whole transcript: its label, then its text. Text of several lines keeps
 * them, each indented, so nothing in it can pass for a label of bit's or for the line that
 * ends the record.
 */
const part = (label: string, text: string): string => {
  const words = neutraliseTag(text.trim());
  return /[\n\r\u0085\u2028\u2029]/u.test(words)
    ? `[${label}]\n${words
        .split(/\r\n|[\n\r\u0085\u2028\u2029]/u)
        .map((line) => `  ${line}`)
        .join("\n")}`
    : `[${label}] ${words}`;
};

/** One message, whole. */
const wholeLines = (entry: MessageEntry): readonly string[] => {
  if (entry.type === "system")
    return [part("bit sent, as its system prompt", entry.text)];
  if (entry.type === "user" && entry.marker === "compacted")
    return [
      part(
        "its harness compacted the conversation; this summary covers what came before",
        entry.text,
      ),
    ];
  const lines: string[] = [];
  if (entry.type === "user" && entry.text.trim() !== "")
    for (const piece of bitMessagePieces(entry.text))
      lines.push(
        piece.kind === "bit"
          ? part("bit sent", piece.framing)
          : part(
              entry.marker === undefined ? "user" : "its harness noted",
              piece.text,
            ),
      );
  for (const each of entry.parts)
    switch (each._tag) {
      case "reply":
        if (each.text.trim() !== "") lines.push(part("it wrote", each.text));
        break;
      case "thinking":
        // Where a model says that it leaves something out, when it says so nowhere else.
        if (each.text.trim() !== "") lines.push(part("it thought", each.text));
        break;
      case "toolCall":
        lines.push(part(`it called ${each.tool ?? "a tool"}`, each.input));
        break;
      case "toolResult":
        lines.push(
          part(
            each.failed ? "the tool answered, failed" : "the tool answered",
            each.output,
          ),
        );
        break;
      case "subagent":
        lines.push(
          part(
            `it started a sub-agent, ${each.status}`,
            [each.description, each.result ?? ""].join("\n"),
          ),
        );
        break;
      default:
        break;
    }
  if (
    entry.type === "assistant" &&
    entry.parts.length === 0 &&
    entry.error === undefined &&
    entry.text.trim() !== ""
  )
    lines.push(part("it wrote", entry.text));
  if (entry.safetyStop !== undefined)
    lines.push(safetyStopLine(entry.safetyStop));
  else if (entry.error !== undefined)
    lines.push(
      part(
        "the session failed here",
        entry.error.trim() === "" ? "no reason given" : entry.error,
      ),
    );
  return lines;
};

/** The whole session, with bit's stored message first where the harness lacks it. */
export const evaluatedTranscript = (input: {
  readonly entries: readonly MessageEntry[];
  readonly stops: readonly SafetyStop[];
  /** The stage's stored message, for a harness whose file has no system prompt. */
  readonly sent: string | undefined;
}): readonly string[] => {
  const lines = linesWithStops(input.entries, input.stops, wholeLines);
  if (input.sent === undefined) return lines;
  return [
    part(
      "bit sent, as its system prompt and its task",
      splitBitMessage(input.sent)?.framing ?? input.sent,
    ),
    ...lines,
  ];
};

/** How much of a transcript fits: at three characters a token, with room for the rest. */
const WINDOW_SHARE = 0.7;
const CHARS_PER_TOKEN = 3;
/** The window of a model whose harness does not say: Claude Code never does before a session. */
const WINDOW_UNKNOWN = 200_000;

export const transcriptRoom = (contextLimit: number | undefined): number =>
  Math.floor((contextLimit ?? WINDOW_UNKNOWN) * WINDOW_SHARE * CHARS_PER_TOKEN);

/** The longest one line of a page may be; a longer one is cut into several. */
const LINE_MAX = 30_000;

/** A transcript whose every line fits a page of the read. */
export const pageable = (lines: readonly string[]): readonly string[] =>
  lines.flatMap((line) => {
    if (line.length <= LINE_MAX) return [line];
    const pieces: string[] = [];
    for (let at = 0; at < line.length; at += LINE_MAX)
      pieces.push(
        `${at === 0 ? "" : "[the same, continued]\n  "}${line.slice(at, at + LINE_MAX)}`,
      );
    return pieces;
  });

/** What of a transcript goes into the evaluator's message: from its start, as fits `room`. */
export const givenOf = (
  lines: readonly string[],
  room: number,
): TranscriptGiven => {
  let size = 0;
  let count = 0;
  for (const line of lines) {
    size += line.length + 1;
    if (count > 0 && size > room) break;
    count += 1;
  }
  return { lines: lines.slice(0, count), left: lines.length - count };
};

/** The transcript, or why there is none to read. */
export interface MainTranscript {
  readonly lines: readonly string[];
  readonly missing: string | null;
}

/** What the agent wrote, reply by reply, oldest first: no thinking, no tools. */
export const repliesOf = (
  entries: readonly MessageEntry[],
): readonly string[] =>
  entries.flatMap((entry) =>
    entry.type !== "assistant"
      ? []
      : entry.parts.length === 0
        ? entry.text.trim() === "" || entry.error !== undefined
          ? []
          : [entry.text.trim()]
        : entry.parts.flatMap((each) =>
            each._tag === "reply" && each.text.trim() !== ""
              ? [each.text.trim()]
              : [],
          ),
  );

/** The main agent's replies for its fallback's task, or null when they cannot be read. */
export const mainAgentReplies = (
  resolver: HarnessResolver["Service"],
  main: StoredStage,
): Effect.Effect<readonly string[] | null> =>
  main.harnessSessionId === null
    ? Effect.succeed([])
    : resolver.resolve(main.ran?.instanceId).pipe(
        Effect.flatMap((resolved) =>
          resolved.harness
            .messages(main.harnessSessionId ?? "", {
              wholeSession: true,
              uncut: true,
            })
            .pipe(Effect.timeout("15 seconds")),
        ),
        Effect.map(repliesOf),
        Effect.catch((failure) =>
          Effect.as(
            Effect.logWarning(
              "a main agent's replies could not be read for its fallback's task",
              { roundId: main.roundId, detail: failure.message },
            ),
            null,
          ),
        ),
      );

/**
 * Reads a planning agent's session back from the harness that ran it. `sent` is the message
 * bit stored on its row; with it the read is the evaluator's, without it the fallback's.
 */
export const readMainTranscript = (
  resolver: HarnessResolver["Service"] | undefined,
  main: StoredStage | undefined,
  whole?: { readonly sent: string | undefined },
): Effect.Effect<MainTranscript> => {
  const render = (
    entries: readonly MessageEntry[],
    sent: string | undefined,
  ) =>
    whole === undefined
      ? mainTranscriptLines(entries, main?.safetyStops ?? [])
      : pageable(
          evaluatedTranscript({
            entries,
            stops: main?.safetyStops ?? [],
            sent,
          }),
        );
  const none = (missing: string): MainTranscript => ({
    lines: render([], whole?.sent),
    missing,
  });
  const sessionId = main?.harnessSessionId ?? null;
  if (main === undefined || sessionId === null)
    return Effect.succeed(
      none("the agent never had a session, so there is no transcript"),
    );
  if (resolver === undefined)
    return Effect.succeed(
      none("no harness runs on this server, so its transcript cannot be read"),
    );
  return resolver.resolve(main.ran?.instanceId).pipe(
    Effect.flatMap((resolved) =>
      Effect.map(
        resolved.harness
          .messages(sessionId, {
            wholeSession: true,
            ...(whole === undefined ? {} : { uncut: true }),
          })
          .pipe(Effect.timeout("15 seconds")),
        (entries) => ({ entries, driver: resolved.harness.instance.driver }),
      ),
    ),
    Effect.match({
      onSuccess: ({ entries, driver }) =>
        entries.length === 0
          ? none("the harness holds no messages of its session")
          : {
              // The operator's rule (2026-12-27): always for Claude Code, never for Pi,
              // whose own file has the system prompt.
              lines: render(entries, driver === "pi" ? undefined : whole?.sent),
              missing: null,
            },
      onFailure: (failure) =>
        none(`its transcript could not be read: ${failure.message}`),
    }),
  );
};
