/**
 * What a planner round's main agent has read this round (thin briefing fix 1, M2).
 *
 * The briefing names each observation on one line (thin briefing 2), and the protocol's
 * rule 2 says to read the full record before building on one. Live, planners anchored new
 * intents to observations they never opened, so the rule is enforced here rather than in
 * wording: `create_exploration_intent` accepts an anchor only after `read_observation` returned that
 * observation **to this session in this round**, and `close_draft` cites an attempt only
 * after `read_attempt` returned it.
 *
 * A surface node is held the same way (surface tree ST2): the three creation tools accept a
 * node in `nodes` only after a read returned what that node holds this round —
 * `read_node_observations` on it, or `read_ancestor_observations` with it among the
 * ancestors read, and not the ancestor read of its own path (ST2 review 1, N7). Keyed by
 * the node's id, not its path, so a path printed two ways (a template, an asset's raw
 * path) is one read.
 *
 * And a node counts only once **every observation on it** was returned to the session
 * (Follow-ups D, RV-M1): a node read marks the node (`"node"`) and each observation line it
 * returned (`"line"`). Live, a Sonnet planner read both refund nodes with `since` set to
 * another node's cursor, got 100 of 131 lines, never followed `next`, and was let build on
 * both. So the gate compares the node's observations as they stand with the lines this
 * session was given — a `since` that skipped older ones, or a cut read not followed, leaves
 * some unread — rather than trusting the read's arguments. An observation
 * `read_observation` returned in full counts as seen too.
 *
 * ## Keyed by the round credential
 *
 * A session is the round's caller scope (`<target>/round/<round>`) plus its write fence.
 * The scope is the round's and only its main agent holds it, so a challenger's read (its
 * own `/challenger/` scope) or a read in an earlier round (another round id) never counts.
 * The fence is part of the key so a round whose authority was superseded and handed to a
 * new session starts with nothing read.
 *
 * ## In memory, on purpose
 *
 * Nothing here is durable and no migration backs it. A server restart empties it, which
 * only means the planner reads again before it anchors: the gate fails safe (it refuses
 * more, never less). The set is bounded: past {@link MAX_SESSIONS} sessions the oldest is
 * forgotten, which again only costs a re-read.
 */
import type { CallerContext } from "../persistence/store";

/** Whose reads are kept apart: a session under a round's fence. */
export type ReadingSession = Pick<
  RoundCallerContext,
  "callerScope" | "roundFence"
>;

/** The round caller, as the planner endpoint narrows it. */
export type RoundCallerContext = Extract<CallerContext, { _tag: "round" }>;

/**
 * `observation` and `attempt`: a full record `read_observation` / `read_attempt` returned.
 * `node`: a node a surface read returned for. `line`: an observation's one line a surface
 * read returned.
 */
export type RoundReadKind =
  | "observation"
  | "attempt"
  | "node"
  | "line"
  /** A page of the transcript an evaluator looks at (round fallback1). */
  | "main_transcript";

/** How many round sessions are remembered before the oldest is forgotten. */
export const MAX_SESSIONS = 256;

export interface RoundReads {
  /** Records that `id` was returned to this session by the read of `kind`. */
  readonly mark: (
    caller: ReadingSession,
    kind: RoundReadKind,
    id: string,
  ) => void;
  /** The ids of `ids` this session has not read, in their order, each once. */
  readonly unread: (
    caller: ReadingSession,
    kind: RoundReadKind,
    ids: readonly string[],
  ) => readonly string[];
}

const sessionKey = (caller: ReadingSession): string =>
  `${caller.callerScope}#${String(caller.roundFence)}`;

/** A fresh, empty read set: one per planner endpoint (one per server process). */
export const makeRoundReads = (): RoundReads => {
  const sessions = new Map<string, Set<string>>();
  return {
    mark: (caller, kind, id) => {
      const key = sessionKey(caller);
      let seen = sessions.get(key);
      if (seen === undefined) {
        seen = new Set();
        sessions.set(key, seen);
        // Map iteration is insertion order: the first key is the oldest session.
        while (sessions.size > MAX_SESSIONS) {
          const oldest = sessions.keys().next().value;
          if (oldest === undefined) break;
          sessions.delete(oldest);
        }
      }
      seen.add(`${kind}:${id}`);
    },
    unread: (caller, kind, ids) => {
      const seen = sessions.get(sessionKey(caller));
      return [...new Set(ids)].filter(
        (id) => seen?.has(`${kind}:${id}`) !== true,
      );
    },
  };
};
