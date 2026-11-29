/**
 * One session's transcript, read-only, from its replay plus live frames (A6 chat
 * generalisation, slice 2): the mount a planner stage (A9 H3/H3b) and a worker attempt's
 * "Worker transcript" (A9 H4b) need.
 *
 * **A function, not a mode of `ConversationSessions`.** Such a transcript has one session,
 * no composer, no picker and no parked words, so the multi-session state would be dead weight
 * around it. What it shares with the interactive chat is where the hard part lives: the
 * replay/live merge (`conversationFeed`, joined at the floor taken before the replay was
 * asked for, so nothing shows twice) and the turn builder (`buildConversationChat`).
 *
 * The caller holds the replay, its floor and whether the session is working; this turns them
 * into the {@link ChatSession} `ChatShell` draws, with a **closed** composer whose sentence
 * says why it cannot be prompted (the planner's "ask the goal agent in Chat"), an optional
 * marker over the thread (what the stage was given), and Stop when the owner offers one.
 */
import type { LiveItem } from "@bit/contracts";

import type {
  ChatComposerSource,
  ChatSession,
  ChatTurnState,
  ChatWords,
  ThreadTurn,
  TurnFooterSource,
} from "./chatShell";
import {
  LOADING_HISTORY,
  buildConversationChat,
  conversationFeed,
  historyOf,
  type ConversationGroup,
  type ConversationHistory,
  type ConversationReplayView,
} from "./conversationChat";
import type { AttachmentLoader } from "./attachmentFiles";

/** The transcript's sources: the replay, if it has answered, and the live feed. */
export interface ReadOnlySource {
  /**
   * The server's replay of the session, with the activity publish order this tab had seen
   * when it was asked for. `undefined` while it has not answered: the thread is `loading`.
   */
  readonly replay:
    | { readonly view: ConversationReplayView; readonly floor: number }
    | undefined;
  /** The target's live feed. Only items whose {@link routeOf} is the period are this one's. */
  readonly live: readonly LiveItem[];
  /** The period the transcript is of: the attempt id, the stage's period. */
  readonly conversationId: string;
  /** Which period a live item belongs to: a worker attempt's `attemptId`. */
  readonly routeOf: (item: LiveItem) => string | null;
  /** Whether the session is working now: the streaming cursor, and pending writes. */
  readonly working: boolean;
  /** The agent, as the turns' notes name it: `planner`, `worker`. */
  readonly agent: string;
  /** How many of the target's events the record feed did not send. `0` when omitted. */
  readonly recordsSkipped?: number;
  /**
   * The session's own records as the server read them from the file (bug-forge C1 fix 2,
   * M1): an attempt's Run started, what its worker recorded, Run settled. Placed by time
   * like the live feed's, one copy of each by id, so they hold however far the target's live
   * window has moved past them. Empty when omitted.
   */
  readonly records?: readonly LiveItem[];
}

/**
 * `conversation` with each of `records` put before the first item newer than it, the records
 * nothing is newer than at the end, oldest first. The conversation's own order is never
 * changed: only the records move.
 */
const mergedByTime = (
  conversation: readonly LiveItem[],
  records: readonly LiveItem[],
): readonly LiveItem[] => {
  // By time, and by the store's order between two committed in the same millisecond: the
  // records come from two reads (the server's and the live window) and arrive in neither's
  // order once joined.
  const pending = [...records].sort(
    (a, b) => a.at - b.at || (a.sequence ?? 0) - (b.sequence ?? 0),
  );
  const items: LiveItem[] = [];
  let next = 0;
  for (const item of conversation) {
    while (next < pending.length && (pending[next]?.at ?? 0) <= item.at) {
      const record = pending[next];
      if (record !== undefined) items.push(record);
      next += 1;
    }
    items.push(item);
  }
  return [...items, ...pending.slice(next)];
};

/**
 * The transcript as one list, its records placed among its conversation by time (bug-forge
 * C1 fix 1, M2).
 *
 * A read-only session has no operator rows of its own, so nothing in `buildConversationChat`
 * places a record that no call of its claims — and a worker's records (Run started, an asset,
 * an observation, Run settled) are written by bit or by tools that are not the chat's write
 * tools. Handed over as feed, every one of them is a "stray" from before this tab's first
 * message, which that function puts at the front: a reloaded finished attempt read "Run
 * settled" above its brief. Live, the same records arrived between the narration around
 * them, in time order.
 *
 * So each record is placed by its own time (`at`, the store's commit time) against the
 * conversation's (the harness entry's time in the replay, the live item's in the tail),
 * before the first item newer than it. Both clocks are this machine's. The replay and the
 * live tail after it keep their order, and a record a write call does claim is still moved
 * beside that call afterwards. The whole is handed over as the history, with no feed: the
 * front-of-the-thread rule is for a chat's own messages, which a read-only one has none of.
 */
const inTimeOrder = (
  history: ConversationHistory,
  feed: readonly LiveItem[],
  read: readonly LiveItem[] = [],
): ConversationHistory => {
  // The server's read and the live window overlap wherever the window still holds a
  // record: both are the same projection of the same row, so one copy by id.
  const records = [
    ...new Map(
      [...read, ...feed.filter((item) => item.origin === "record")].map(
        (item) => [item.id, item],
      ),
    ).values(),
  ];
  const conversation = [
    ...history.items,
    ...feed.filter((item) => item.origin !== "record"),
  ];
  return { ...history, items: mergedByTime(conversation, records) };
};

/** The turns of one read-only session: replayed, then live, joined at the replay's floor. */
export const readOnlyGroups = (
  source: ReadOnlySource,
): readonly ConversationGroup[] => {
  const replayed =
    source.replay === undefined
      ? LOADING_HISTORY
      : historyOf(source.replay.view);
  const history = inTimeOrder(
    replayed,
    conversationFeed({
      own: [],
      floors: undefined,
      live: source.live,
      conversationId: source.conversationId,
      routeOf: source.routeOf,
      historyFloor: source.replay?.floor,
      replayed: replayed.items,
      working: source.working,
      callInFlight: source.working,
    }),
    source.records,
  );
  return buildConversationChat({
    agent: source.agent,
    history,
    items: [],
    working: source.working,
    recordsSkipped: source.recordsSkipped ?? 0,
  });
};

/** What a read-only chat says, beside its turns. */
export interface ReadOnlyChatInput {
  /** The turns, read when the shell draws: usually {@link readOnlyGroups} over live state. */
  readonly groups: () => readonly ConversationGroup[];
  readonly label: string;
  /** The empty page's sentence; a function when it changes (what the replay found). */
  readonly empty: string | (() => string);
  /**
   * Why the box is closed: "The planner can't be prompted. To redirect it, ask …". Absent:
   * no box at all (bug-forge C1's attempt transcript: a worker is never typed into).
   */
  readonly closed?: string | undefined;
  /**
   * A box after all (bug-forge C3, A12 W1): the worker transcript's composer, which sends
   * the operator's message into the attempt's session — or, on a finished attempt, the same
   * box disabled. Read when the shell draws. Takes the place of {@link closed}.
   */
  readonly composer?: (() => ChatComposerSource) | undefined;
  /** A sentence over the thread — what the stage was given — or `""`. */
  readonly marker?: () => string;
  /** The narration connection's notice (`connectionNote`), or `""`. */
  readonly connection?: () => string;
  readonly turn: () => ChatTurnState;
  /** Stops the session's turn (Stop round, Stop run). Absent: no Stop. */
  readonly stop?: () => void;
  readonly words: ChatWords;
  readonly footer: () => TurnFooterSource;
  readonly loadFile?: AttachmentLoader;
}

/** The {@link ChatSession} for a read-only transcript: no composer of its own, ever. */
export const readOnlyChat = (
  input: ReadOnlyChatInput,
): ChatSession<ThreadTurn> => {
  const session: ChatSession<ThreadTurn> = {
    label: input.label,
    get empty() {
      return typeof input.empty === "string" ? input.empty : input.empty();
    },
    get groups() {
      return input.groups();
    },
    get note() {
      return input.marker?.() ?? "";
    },
    get connection() {
      return input.connection?.() ?? "";
    },
    get turn() {
      return input.turn();
    },
    ...(input.stop === undefined ? {} : { stop: input.stop }),
    ...(input.closed === undefined || input.composer !== undefined
      ? {}
      : { composer: { closed: input.closed } }),
    words: input.words,
    get footer() {
      return input.footer();
    },
    // Nothing in a read-only transcript is sent now: no bubble carries the mark.
    sentNowTitle: "",
    ...(input.loadFile === undefined ? {} : { loadFile: input.loadFile }),
  };
  // A getter, so the box follows the state it reads (spreading one would freeze it).
  const composer = input.composer;
  if (composer !== undefined)
    Object.defineProperty(session, "composer", {
      get: composer,
      enumerable: true,
    });
  return session;
};
