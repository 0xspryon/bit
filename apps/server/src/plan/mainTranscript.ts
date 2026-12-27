/**
 * The main agent's transcript as its round's fallback reads it (round fallback1): the lines
 * `read_attempt` shows a worker, with three differences.
 *
 * - **A refusal or an error is a line where it happened.** That is what the reader looks for.
 * - **The stops bit saw live are put in.** Claude Code does not store the message of an
 *   answer that was stopped at once, so its transcript jumps from the question to the retry;
 *   the stage's row holds each stop with its time (`round_stages.safety_stops`).
 * - **A steer's words are quoted.** A worker is never shown another's steer, since it acted
 *   on one once; a fallback that takes over carries on the work the steer was for.
 *
 * And a reply is quoted much longer: a refusal can be the last sentence of a long answer.
 */
import type { SafetyStop } from "@bit/contracts";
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
export const mainTranscriptLines = (
  entries: readonly MessageEntry[],
  stops: readonly SafetyStop[],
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
    lines.push(...transcriptLines(entry, FALLBACKS_TRANSCRIPT));
  }
  lines.push(...left.map((stop) => safetyStopLine(stop.words)));
  return lines;
};

/** The transcript, or why there is none to read. */
export interface MainTranscript {
  readonly lines: readonly string[];
  readonly missing: string | null;
}

/** Reads the main agent's session back from the harness that ran it. */
export const readMainTranscript = (
  resolver: HarnessResolver["Service"] | undefined,
  main: StoredStage | undefined,
): Effect.Effect<MainTranscript> => {
  const none = (missing: string): MainTranscript => ({
    lines: mainTranscriptLines([], main?.safetyStops ?? []),
    missing,
  });
  const sessionId = main?.harnessSessionId ?? null;
  if (main === undefined || sessionId === null)
    return Effect.succeed(
      none("the main agent never had a session, so there is no transcript"),
    );
  if (resolver === undefined)
    return Effect.succeed(
      none("no harness runs on this server, so its transcript cannot be read"),
    );
  return resolver.resolve(main.ran?.instanceId).pipe(
    Effect.flatMap((resolved) =>
      resolved.harness
        .messages(sessionId, { wholeSession: true })
        .pipe(Effect.timeout("15 seconds")),
    ),
    Effect.match({
      onSuccess: (entries) =>
        entries.length === 0
          ? none("the harness holds no messages of its session")
          : {
              lines: mainTranscriptLines(entries, main.safetyStops),
              missing: null,
            },
      onFailure: (failure) =>
        none(`its transcript could not be read: ${failure.message}`),
    }),
  );
};
