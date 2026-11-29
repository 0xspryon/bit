/**
 * One worker attempt's conversation, replayed from its harness session as the live stream's
 * own items (bug-forge C1): what the attempt transcript page draws in the chat's look,
 * read-only.
 *
 * It is a round's replay (`plan/roundNarration.ts`) for an attempt: the same four answers
 * (`harness`, `pending`, `forgotten`, `none`), the same projection (`projectReplay`), and
 * the same rule for an instance this server does not configure — it is not asked about,
 * since asking the harness we do have would get a confident "no such session" for a session
 * that may be alive elsewhere.
 *
 * What differs is what a worker's `user` entries are: every one is bit's — the attempt's
 * brief, a handoff request, a planner's steer or stop, a wind-down request — so each is
 * shown by its framing, the readable part of the tag, as a round's steers are, and none is
 * dropped: unlike a round's prompt, an attempt's brief is not on the page anywhere else.
 */
import { Duration, Effect } from "effect";

import { bitMessagePieces } from "@bit/prompts";
import type { LiveItem, RoundNarrationSource } from "@bit/contracts";

import { SESSION_NOT_FOUND_TAG } from "../harness/agentHarness";
import type { HarnessResolver } from "../harness/resolver";
import { projectReplay } from "./liveTranscript";

/** How long the harness is given to answer: a round's five seconds, for its reasons. */
export const ATTEMPT_NARRATION_FETCH_TIMEOUT: Duration.Input = "5 seconds";

/** How many items one attempt's replay answers with before it says it stopped. */
export const ATTEMPT_NARRATION_READ_LIMIT = 1_000;

/** What the route answers, minus the ids it already holds. */
export interface AttemptNarrationRead {
  readonly source: RoundNarrationSource;
  readonly ephemeral: boolean;
  readonly note: string;
  readonly items: readonly LiveItem[];
  readonly truncated: boolean;
}

const empty = (
  source: "pending" | "forgotten" | "none",
  note: string,
): AttemptNarrationRead => ({
  source,
  ephemeral: false,
  note,
  items: [],
  truncated: false,
});

/** One attempt's conversation, as the harness still has it. Never fails. */
export const attemptNarration = Effect.fnUntraced(function* (input: {
  readonly resolver: HarnessResolver["Service"];
  readonly attemptId: string;
  readonly harnessSessionId: string | null;
  readonly harnessInstanceId: string | null;
  /** Whether the attempt runs now: an empty answer is then `pending`, not `none`. */
  readonly running: boolean;
  readonly limit?: number | undefined;
  readonly fetchTimeout?: Duration.Input | undefined;
}) {
  const sessionId = input.harnessSessionId;
  if (sessionId === null || sessionId === "") {
    return input.running
      ? empty(
          "pending",
          "This attempt is starting: its harness session does not exist yet.",
        )
      : empty(
          "none",
          "This attempt never opened a harness session, so it has no transcript.",
        );
  }
  const resolved = yield* Effect.result(
    input.resolver.resolve(input.harnessInstanceId ?? undefined),
  );
  if (resolved._tag === "Failure") {
    return empty(
      "forgotten",
      `${resolved.failure.message} This attempt's transcript can only come from the harness, so it is unavailable here.`,
    );
  }
  if (
    input.harnessInstanceId !== null &&
    resolved.success.instance.instanceId !== input.harnessInstanceId
  ) {
    return empty(
      "forgotten",
      `This attempt ran on harness instance '${input.harnessInstanceId}', which this server does not configure, so its transcript cannot be asked for here.`,
    );
  }
  const displayName = resolved.success.instance.displayName;
  const fetched = yield* Effect.result(
    Effect.timeout(
      resolved.success.harness.messages(sessionId),
      input.fetchTimeout ?? ATTEMPT_NARRATION_FETCH_TIMEOUT,
    ),
  );
  if (fetched._tag === "Failure") {
    const failure = fetched.failure;
    const deleted =
      failure._tag === "HarnessTransportError" &&
      (failure.tag === SESSION_NOT_FOUND_TAG || failure.status === 404);
    return empty(
      "forgotten",
      deleted
        ? `${displayName} no longer holds this attempt's session. Harnesses keep their own transcripts for a while and then delete them, so this is the normal answer for an older attempt.`
        : `${displayName} could not be asked about this attempt's session: ${failure.message}`,
    );
  }
  if (fetched.success.length === 0) {
    /*
     * A finished attempt with nothing under its session is a transcript that is gone, not
     * one the harness holds empty (bug-forge C1 fix 1, L2): bit's brief opens every attempt,
     * so a session that ran holds at least that. Claude Code answers a session file it no
     * longer has with no messages rather than not-found, so this is where "gone" is said.
     */
    return input.running
      ? empty(
          "pending",
          `${displayName} holds nothing for this attempt yet; what it says appears here as it says it.`,
        )
      : empty(
          "forgotten",
          `${displayName} no longer has anything under this attempt's session: its transcript is gone. Harnesses delete their own transcripts after a while, so this is the normal answer for an older attempt.`,
        );
  }
  // bit's messages read by their framing, as a round's steers do: the tag is bit's envelope.
  const entries = fetched.success.map((entry) => {
    const pieces = entry.type === "user" ? bitMessagePieces(entry.text) : [];
    if (!pieces.some((piece) => piece.kind === "bit")) return entry;
    return {
      ...entry,
      text: pieces
        .map((piece) => (piece.kind === "bit" ? piece.framing : piece.text))
        .join("\n"),
    };
  });
  const { items } = projectReplay({
    entries,
    subject: { _tag: "attempt", attemptId: input.attemptId },
    harnessSessionId: sessionId,
    users: "other",
    fallbackAt: Date.now(),
  });
  /*
   * The newest items, as the goal chat keeps them (bug-forge C1 fix 1, L1): an attempt is
   * read to see how it went and how it ended, which is at its end, and a running one's live
   * items join that end. Cutting the front keeps both; cutting the end hid the ending and
   * left a gap before the live tail.
   */
  const limit = input.limit ?? ATTEMPT_NARRATION_READ_LIMIT;
  const kept = items.length > limit ? items.slice(items.length - limit) : items;
  return {
    source: "harness",
    ephemeral: true,
    note:
      items.length === 0
        ? `${displayName} holds this attempt's session, and nothing in it can be shown.`
        : `From ${displayName}.${items.length > kept.length ? ` Shortened to the most recent ${String(kept.length)} items.` : ""}`,
    items: kept,
    truncated: items.length > kept.length,
  } satisfies AttemptNarrationRead;
});
