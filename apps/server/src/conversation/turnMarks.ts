/**
 * The durable mark of a conversation turn in flight (goal port P4 fix 1, M2), written to the
 * target's own store for the live-session registry (`LiveSessionRole.turns`).
 *
 * A goal chat or an importer chat records no outcome of its own, so after a server death the
 * harness answers `abandoned` for every one of them, idle or not. This mark is what tells
 * them apart: it is written before a message goes to the harness, taken away when the
 * session goes idle, and left alone by a server stop. A restart owes the "your last turn was
 * cut off" note only to a session that still has one (`recovery/continuationDispatcher.ts`).
 *
 * Neither write may fail the message or the close: a mark that could not be written is
 * logged, and costs at most one continuation owed or not owed after the next restart.
 */
import { Effect } from "effect";

import type { TargetStores } from "../persistence/targetStores";
import type { ObservationStore } from "../persistence/store";

/** What a mark needs of a live session: its target, its harness session and its id. */
export interface TurnEntry {
  readonly id: string;
  readonly targetId: string;
  readonly sessionId: string;
}

export interface ConversationTurnMarks {
  /** Answers the mark written, or `undefined` when it could not be written. */
  readonly open: (entry: TurnEntry) => Effect.Effect<number | undefined>;
  /**
   * Takes the session's mark away: only `mark`, as `open` answered it, when one is given —
   * a later message's mark stays (goal port P6, P5 review F3) — or any mark without one.
   */
  readonly settled: (entry: TurnEntry, mark?: number) => Effect.Effect<void>;
}

export const conversationTurnMarks = (
  stores: TargetStores["Service"],
  what: string,
): ConversationTurnMarks => {
  const write = <A>(
    entry: TurnEntry,
    action: "open" | "settled",
    run: (
      store: ObservationStore["Service"],
    ) => Effect.Effect<A, { readonly message: string }>,
  ): Effect.Effect<A | undefined> =>
    stores.open(entry.targetId).pipe(
      Effect.flatMap(run),
      Effect.scoped,
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logWarning(
            action === "open"
              ? "a conversation turn could not be marked in flight; a restart while it runs will not continue it"
              : "a conversation turn could not be marked settled; a restart may continue a conversation that was idle",
            { what, id: entry.id, sessionId: entry.sessionId, cause },
          ),
          undefined,
        ),
      ),
    );
  return {
    open: (entry) =>
      write(entry, "open", (store) =>
        store.openConversationTurn({
          harnessSessionId: entry.sessionId,
          targetId: entry.targetId,
        }),
      ),
    settled: (entry, mark) =>
      Effect.asVoid(
        write(entry, "settled", (store) =>
          store.settleConversationTurn(
            entry.sessionId,
            mark === undefined ? undefined : { openedAt: mark },
          ),
        ),
      ),
  };
};
