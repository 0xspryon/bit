/**
 * The goal chat as the shared chat thread draws it (bug-forge C2, A9 H2–H2e).
 *
 * The goal conversation's own builder (`chat.ts`, {@link buildGoalConversation}) keeps doing
 * the goal-specific half: which live items are this goal session's, the replay/live floor,
 * and this tab's sent turns placed among them and cancelled against the replay. It answers
 * one group holding the whole conversation in order, operator rows included.
 *
 * This module hands that one ordered list to the shared turn builder
 * ({@link buildConversationChat}), which cuts it at each operator row into turns — the
 * operator's bubble, then what the agent did and said — exactly as the importer's chat and
 * the attempt transcript page are cut. `ChatShell` then draws the goal chat with the same
 * thread, message, tool-row, thinking and footer components as every other chat (A9 H2: "The
 * Chat tab mounts the same chat used everywhere else").
 */
import type { GoalConversationView, LiveItem } from "@bit/contracts";

import { isBitLine, type GoalChatView } from "./chat";
import {
  buildConversationChat,
  type ConversationGroup,
  type ConversationHistory,
} from "./conversationChat";

/**
 * Where the goal conversation's words came from, as the shared builder's history source.
 *
 * `absent` (nobody has talked to this goal) with rows on screen is this tab's first message
 * going out: the rows are the conversation. Not read yet with rows on screen is the live feed
 * arriving before the replay: drawn as it comes, not as "loading".
 */
const sourceOf = (
  conversation: GoalConversationView | undefined,
  rows: number,
): ConversationHistory["source"] => {
  if (conversation === undefined) return rows > 0 ? "harness" : "loading";
  // Nobody had talked to it, or the harness held nothing yet, when the replay was read: the
  // rows since are the conversation, and the replay's sentence about its absence is stale.
  if (
    (conversation.source === "absent" || conversation.source === "pending") &&
    rows > 0
  )
    return "harness";
  return conversation.source;
};

/**
 * The rows as the items they were built from — each row's call, record and result, in that
 * order — with each record no call claimed placed by when it was written.
 *
 * **Every item of a row, not the row's item alone** (bug-forge C2 fix 2, M1). The shared
 * builder pairs and folds again, and it can only do that with what it is handed: a row's
 * `item` is its record when a write was recorded and never its result, so handing over only
 * that dropped every tool result (a refusal read "unresolved", no tool showed its output)
 * and every call behind a record. The shared builder then paired those records again on
 * whatever call was left — for a call the server refused and the agent retried under the
 * same operation id, the refused one, whose result was no longer there to say it wrote
 * nothing.
 *
 * **Placed by time** (bug-forge C2 fix 1, M1). The goal builder draws the replay first and
 * this tab's feed after it, so after a reload every record of the session comes after every
 * replayed word. A record its call claimed is drawn in the call's place already. One no
 * call made — bit's delivery of a critical message on Approve once — stayed at the end,
 * under the turn's footer, though it was written before what the agent said after it. It
 * goes after the last item written at or before it; one older than everything goes first.
 */
const byTime = (rows: GoalChatView["groups"][number]["rows"]): LiveItem[] => {
  const stray = (row: (typeof rows)[number]): boolean =>
    row.item.origin === "record" && row.proposedBy === null;
  const placed = rows
    .filter((row) => !stray(row))
    .flatMap((row) =>
      [row.proposedBy, row.item, row.result].filter(
        (item): item is LiveItem => item !== null,
      ),
    );
  for (const row of rows) {
    if (!stray(row)) continue;
    const after = placed.findLastIndex((item) => item.at <= row.item.at);
    placed.splice(after + 1, 0, row.item);
  }
  return placed;
};

/**
 * The goal conversation cut into turns, one per operator message, for `ChatShell`.
 *
 * `working` is whether the goal agent still owes an answer ({@link App.goalAwaiting}): the
 * newest turn shows the agent working while it does.
 */
export const goalThreadGroups = (
  view: GoalChatView,
  working: boolean,
): readonly ConversationGroup[] => {
  const group = view.groups[0];
  if (group === undefined) return [];
  const conversation = group.subject.conversation;
  const items = byTime(group.rows);
  const source = sourceOf(conversation, items.length);
  const history: ConversationHistory = {
    source,
    // No note over words the harness did answer with: "From Claude Code, which may delete
    // it…" is one of the long explanatory notes the design leaves out (bug-forge C1). A
    // conversation with no words keeps its sentence, which is all it has to show.
    note: source === "harness" ? "" : (conversation?.note ?? ""),
    truncated: conversation?.truncated ?? false,
    items,
  };
  const groups = buildConversationChat({
    history,
    items: [],
    working,
    agent: "goal agent",
    // The goal builder's own pairing, which its rows already carry: the shared builder only
    // cuts and draws them (bug-forge C2 fix 2, M1).
    pairing: new Map(
      group.rows.flatMap((row) =>
        row.proposedBy === null ? [] : [[row.proposedBy.id, row.item] as const],
      ),
    ),
  });
  return openedByBit(groups, working);
};

/**
 * A session bit opened (Answer, a planner question) as its first turn (bug-forge C2 fix 1,
 * L5): the leading group starts with bit's own message, so it is not "earlier in this
 * session" and its words are not held nowhere — they are right there, under the `bit` row.
 * Its prose is the turn's: replayed words with no note, the agent working on it, or a reply
 * not come yet.
 */
const openedByBit = (
  groups: readonly ConversationGroup[],
  working: boolean,
): readonly ConversationGroup[] => {
  const first = groups[0];
  if (
    first === undefined ||
    first.key !== "earlier" ||
    first.rows[0] === undefined ||
    !isBitLine(first.rows[0].item)
  ) {
    return groups;
  }
  const spoke = first.rows.length > 1;
  const latest = groups.length === 1;
  return [
    {
      ...first,
      subject: {
        ...first.subject,
        opener: true,
        working: latest && working,
        // The turn runs from bit's message, so its footer says how long it took.
        startedAt: first.rows[0].item.at,
      },
      prose:
        first.prose._tag === "replayed"
          ? first.prose
          : spoke || !latest
            ? { _tag: "live" }
            : {
                _tag: "pending",
                note: "The goal agent has not answered yet.",
              },
    },
    ...groups.slice(1),
  ];
};
