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

import {
  bitMessagePieces,
  CONSTRAINT_NOTICE_SENDER,
  constraintNoticeOf,
  FACT_NOTICE_SENDER,
  factNoticeOf,
  PERMISSION_NOTICE_SENDER,
  permissionNoticeOf,
  GOAL_CHAT_SENDER,
  PLANNER_SENDER,
  senderMessageOf,
  toldVerdictOf,
  type BitMessageKind,
} from "@bit/prompts";
import type { LiveItem, RoundNarrationSource } from "@bit/contracts";

import {
  SESSION_NOT_FOUND_TAG,
  type MessageEntry,
} from "../harness/agentHarness";
import type { HarnessResolver } from "../harness/resolver";
import {
  projectNarration,
  projectReplay,
  type ReplayUserAs,
} from "./liveTranscript";
import { attemptPart, type SliceAttempt } from "./sessionSlices";

/**
 * The messages that open an attempt: a trigger pointing at `bit_read_task` (or, before goal
 * port slice F, the whole brief). Not drawn (A12 W1: no start marker); the `read_task` call
 * that follows shows the task.
 */
const OPENINGS: ReadonlySet<BitMessageKind> = new Set([
  "worker-attempt",
  "worker-handoff",
  "worker-resume",
]);

/**
 * A worker session's `user` entries, one per message, each classified for the replay
 * (bug-forge C3, A12 W2):
 *
 * - the operator's words (an `operator-message`'s text after its tag) — a bubble, "You";
 * - a goal agent's or a planner's message — a bubble, its sender's line (`Goal chat: …`,
 *   `Planner: …`) as its text, the same bubble as the operator's;
 * - a constraint notice — a bubble too (ST3c, item 14), `Constraints: ` and its change lines;
 * - the opening trigger — not drawn;
 * - bit's own requests (the handoff summary request, the end_attempt reminder, a wind-down
 *   request, a task revision) — a line of bit's, by its framing, as before.
 *
 * Claude Code stores steers taken together as one entry: each message in it becomes an entry
 * of its own, in order, with the entry's time.
 */
export const attemptUserEntries = (
  stored: readonly MessageEntry[],
): {
  readonly entries: readonly MessageEntry[];
  readonly classify: (entry: MessageEntry) => ReplayUserAs;
} => {
  const how = new Map<MessageEntry, ReplayUserAs>();
  const entries: MessageEntry[] = [];
  const push = (
    entry: MessageEntry,
    text: string,
    as: ReplayUserAs,
    keepIds: boolean,
  ) => {
    const { messageIds, ...rest } = entry;
    const made: MessageEntry = {
      ...rest,
      text,
      ...(keepIds && messageIds !== undefined ? { messageIds } : {}),
    };
    how.set(made, as);
    entries.push(made);
  };
  for (const entry of stored) {
    if (entry.type !== "user" || entry.marker !== undefined) {
      entries.push(entry);
      continue;
    }
    const pieces = bitMessagePieces(entry.text);
    if (!pieces.some((piece) => piece.kind === "bit")) {
      // No tag at all: not bit's words, so the operator's (none is sent that way today).
      push(entry, entry.text, { as: "message", headline: "You" }, true);
      continue;
    }
    let first = true;
    let operatorNext = false;
    for (const piece of pieces) {
      const keep = first;
      first = false;
      if (piece.kind === "other") {
        if (piece.text.trim() === "") continue;
        // An operator-message's own words follow its tag.
        push(
          entry,
          piece.text,
          operatorNext ? { as: "message", headline: "You" } : { as: "bit" },
          keep,
        );
        operatorNext = false;
        continue;
      }
      operatorNext = piece.messageKind === "operator-message";
      if (operatorNext) continue;
      if (OPENINGS.has(piece.messageKind)) {
        // The verdict a fresh worker's opening told it in a parked worker's place
        // (findings loop F6c): bit's own line, as a woken session's first message is.
        const told = toldVerdictOf(piece.framing);
        if (told !== undefined) push(entry, told, { as: "bit" }, keep);
        continue;
      }
      // A constraint notice (ST3c, item 14): the bubble the live stream drew, its change lines.
      const notice =
        piece.messageKind === "constraints-changed"
          ? constraintNoticeOf(piece.framing)
          : undefined;
      if (notice !== undefined) {
        push(
          entry,
          notice,
          { as: "message", headline: CONSTRAINT_NOTICE_SENDER },
          keep,
        );
        continue;
      }
      // A fact notice (surface tree ST4), drawn the same way.
      const factNotice =
        piece.messageKind === "facts-changed"
          ? factNoticeOf(piece.framing)
          : undefined;
      if (factNotice !== undefined) {
        push(
          entry,
          factNotice,
          { as: "message", headline: FACT_NOTICE_SENDER },
          keep,
        );
        continue;
      }
      // What it may do with a reached service (round contexts4), the same way.
      const permissionNotice =
        piece.messageKind === "permissions-changed"
          ? permissionNoticeOf(piece.framing)
          : undefined;
      if (permissionNotice !== undefined) {
        push(
          entry,
          permissionNotice,
          { as: "message", headline: PERMISSION_NOTICE_SENDER },
          keep,
        );
        continue;
      }
      const line = senderMessageOf(piece.framing);
      if (line !== undefined) {
        push(
          entry,
          line,
          {
            as: "message",
            headline: line.startsWith(`${GOAL_CHAT_SENDER}: `)
              ? GOAL_CHAT_SENDER
              : PLANNER_SENDER,
          },
          keep,
        );
        continue;
      }
      push(entry, piece.framing, { as: "bit" }, keep);
    }
  }
  return {
    entries,
    classify: (entry) => how.get(entry) ?? { as: "bit" },
  };
};

/** An operator message held in memory until the transcript has it (fix 2, L1). */
export interface UntakenMessageShown {
  readonly messageId: string;
  readonly text: string;
  readonly acceptedAt: number;
}

/**
 * A held operator message as the bubble the live stream drew when it was sent (the `sent`
 * item, `projectNarration`), with an id of its own: the same look before a reload and after.
 */
const untakenItem = (
  attemptId: string,
  harnessSessionId: string,
  message: UntakenMessageShown,
): LiveItem => {
  const frame = projectNarration({
    id: 0,
    targetId: "",
    subject: { _tag: "attempt", attemptId },
    harnessSessionId,
    entry: {
      type: "bit",
      sequence: undefined,
      at: message.acceptedAt,
      outcome: undefined,
      detail: {
        _tag: "sent",
        sender: "operator",
        text: message.text,
        messageId: message.messageId,
      },
    },
  });
  if (frame?._tag !== "item")
    throw new Error("a sent message always projects to an item");
  return { ...frame, id: `untaken:${message.messageId}` };
};

/**
 * What Claude Code's interrupt marker (`[Request interrupted by user for tool use]`) says when
 * bit itself ended the worker's turn after its end_attempt (bug-forge C4, C3 review 3 N3): the
 * marker reads as the operator's Stop otherwise.
 */
export const BIT_ENDED_TURN_TEXT =
  "bit ended the worker's turn: it had ended its attempt with end_attempt";

/**
 * What Claude Code's interrupt marker says when bit's server stopping ended the worker's turn
 * (bug-forge C4 fix 1, N1): the CLI writes it as the user's, and a server stop is not one.
 */
export const SERVER_STOPPED_TURN_TEXT =
  "bit's server stopped while the worker ran, which ended its turn";

/**
 * What Claude Code's interrupt marker says when a wind-down ran out of time and bit
 * force-stopped the worker's turn (bug-forge E, C4 review 2 L4).
 */
export const WIND_DOWN_FORCE_STOPPED_TEXT =
  "bit stopped the worker's turn: its wind-down ran out of time";

/** Whether the attempt's run was ended by a wind-down's force-stop, not anybody's Stop (L4). */
export const forceStoppedRun = (row: {
  readonly force_stopped_at: number | null;
  readonly stopped_at: number | null;
}): boolean => row.force_stopped_at !== null && row.stopped_at === null;

/**
 * Whether the attempt's run was ended by bit's server stopping (N1): `interrupted` with no
 * Stop of anybody's, no end of its worker's own, and no wind-down that ended another way.
 */
export const serverStoppedRun = (row: {
  readonly status: string;
  readonly stopped_at: number | null;
  readonly end_at: number | null;
  readonly wind_down_end: string | null;
  readonly start_refusal: string | null;
}): boolean =>
  row.status === "interrupted" &&
  row.stopped_at === null &&
  row.end_at === null &&
  row.start_refusal === null &&
  (row.wind_down_end === null || row.wind_down_end === "server_stopped");

const isInterruptMarker = (item: LiveItem): boolean =>
  item.kind === "turn.other" && item.headline === "interrupted";

/**
 * The interrupt markers bit caused, said as bit's, never as a Stop of the operator's:
 *
 * - after the worker's own end (`endAt`), each marker at or after it, as
 *   {@link BIT_ENDED_TURN_TEXT} — an ended attempt takes no Stop;
 * - when the server's stop ended the run (`serverStopped`), the **last** marker of its part,
 *   when nothing the worker did follows it, as {@link SERVER_STOPPED_TURN_TEXT} — or, when a
 *   wind-down's force-stop ended it (`forceStopped`), as {@link WIND_DOWN_FORCE_STOPPED_TEXT}. The server
 *   records the end after it has ended the session, so the marker's time says nothing; its
 *   place does — the stop was the last thing that happened to the run. An earlier marker
 *   (a turn the operator's Send now cut) stays as the harness wrote it.
 */
const bitCutMarkers = (
  items: readonly LiveItem[],
  cut: {
    readonly endAt?: number | null | undefined;
    readonly serverStopped?: boolean | undefined;
    readonly forceStopped?: boolean | undefined;
  },
): readonly LiveItem[] => {
  const endAt = cut.endAt;
  const ended =
    endAt === null || endAt === undefined
      ? items
      : items.map((item) =>
          isInterruptMarker(item) && item.at >= endAt
            ? { ...item, body: BIT_ENDED_TURN_TEXT }
            : item,
        );
  const lastText =
    cut.forceStopped === true
      ? WIND_DOWN_FORCE_STOPPED_TEXT
      : cut.serverStopped === true
        ? SERVER_STOPPED_TURN_TEXT
        : undefined;
  if (lastText === undefined) return ended;
  const last = ended.map(isInterruptMarker).lastIndexOf(true);
  if (
    last < 0 ||
    ended.slice(last + 1).some((item) => item.kind !== "turn.other")
  )
    return ended;
  return ended.map((item, index) =>
    index === last ? { ...item, body: lastText } : item,
  );
};

/**
 * What the page says when the attempt's part comes from a read a compaction cut (bug-forge E,
 * C4 review 2 L1): the harness's history before the compaction could not be read.
 */
export const PARTIAL_HISTORY_NOTE =
  "Its history before the last compaction could not be read, so this part may be only its end.";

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
  /**
   * When its worker ended it with end_attempt (the row's `end_at`): Claude Code's interrupt
   * marker after it is bit's own cut, and says so (bug-forge C4, C3 review 3 N3).
   */
  readonly endAt?: number | null | undefined;
  /**
   * bit's server stopping ended its run (`serverStoppedRun`, bug-forge C4 fix 1, N1): Claude
   * Code's last interrupt marker is that stop, and says so.
   */
  readonly serverStopped?: boolean | undefined;
  /** A wind-down's force-stop ended its run (`forceStoppedRun`, bug-forge E, L4). */
  readonly forceStopped?: boolean | undefined;
  /**
   * It reopened an earlier attempt's harness session (bug-forge C4): its part of that session
   * begins at its own resume message. Without it, the attempt opened the session, and its part
   * ends where a later attempt reopened it (`sessionSlices.ts`).
   */
  readonly continues?: boolean | undefined;
  /**
   * Its row's start and end (bug-forge C4 fix 1, M1): what tells its part in a read a
   * compaction cut (`sessionSlices.ts`).
   */
  readonly startedAt?: number | undefined;
  readonly endedAt?: number | null | undefined;
  /**
   * The attempts that worked in the same session (`sessionSiblings`, bug-forge E): what lets
   * a cut read place a compaction made while paused and tell a killed attempt.
   */
  readonly siblings?: readonly SliceAttempt[] | undefined;
  readonly limit?: number | undefined;
  readonly fetchTimeout?: Duration.Input | undefined;
  /**
   * The operator's messages this process delivered that the transcript may not hold yet
   * (bug-forge C3 fix 2, L1), given the message ids the transcript just read does hold: the
   * run supervisor's in-memory hold. Each is drawn after the transcript as the live bubble
   * is, so a reload before a Pi worker takes a message still shows it.
   */
  readonly untaken?:
    | ((
        written: ReadonlySet<string>,
      ) => Effect.Effect<readonly UntakenMessageShown[]>)
    | undefined;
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
      // The whole session: a compaction must not drop where each part begins (C4 fix 1).
      resolved.success.harness.messages(sessionId, { wholeSession: true }),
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
  // Only this attempt's part of a session several attempts worked in (bug-forge C4).
  const part = attemptPart(
    fetched.success,
    {
      id: input.attemptId,
      continues: input.continues === true,
      startedAt: input.startedAt,
      endedAt: input.endedAt,
    },
    input.siblings,
  );
  const own = part.entries;
  if (own.length === 0) {
    return part.missing === "compacted"
      ? empty(
          "forgotten",
          `${displayName} compacted this session after this attempt's part, and its transcript now starts at that compaction's summary, so this attempt's part is no longer in it.`,
        )
      : input.running
        ? empty(
            "pending",
            `${displayName} holds this attempt's session; its own part begins with its first message, which has not reached it yet.`,
          )
        : empty(
            "none",
            "This attempt was to reopen an earlier attempt's session, and its first message never reached it, so it has no part of that conversation.",
          );
  }
  const { entries, classify } = attemptUserEntries(own);
  const projected = bitCutMarkers(
    projectReplay({
      entries,
      subject: { _tag: "attempt", attemptId: input.attemptId },
      harnessSessionId: sessionId,
      users: classify,
      fallbackAt: Date.now(),
    }).items,
    {
      endAt: input.endAt,
      serverStopped: input.serverStopped,
      forceStopped: input.forceStopped,
    },
  );
  // Read from the harness's own entries: the operator bubble the replay draws keeps none.
  const written = new Set(own.flatMap((entry) => entry.messageIds ?? []));
  const held = input.untaken === undefined ? [] : yield* input.untaken(written);
  const items = [
    ...projected,
    ...held.map((message) => untakenItem(input.attemptId, sessionId, message)),
  ];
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
        : `From ${displayName}.${part.partial === true ? ` ${PARTIAL_HISTORY_NOTE}` : ""}${items.length > kept.length ? ` Shortened to the most recent ${String(kept.length)} items.` : ""}`,
    items: kept,
    truncated: items.length > kept.length,
  } satisfies AttemptNarrationRead;
});
