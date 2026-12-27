/**
 * A fact or a constraint the goal agent saves on the operator's word (round savepause1):
 * whose word it was, and when it is said already. What `factStore` and `constraintStore`
 * share of it.
 */
import type { SavedFromChat } from "@bit/contracts";

import { type Reach, reaches } from "./reach";

/** The goal chat a save came from, and the operator's words that asked for it. */
export interface ChatSave {
  readonly goalId: string;
  readonly goalSessionId: string;
  readonly words: string;
}

/** Who a save's event names: the operator, or the goal-agent session that wrote it for them. */
export const saveScope = (targetId: string, from?: ChatSave): string =>
  from === undefined
    ? `${targetId}/operator`
    : `${targetId}/goal/${from.goalId}/${from.goalSessionId}`;

/** What a page shows of it, from a row's own columns; nothing for one written on its page. */
export const fromChatOf = (row: {
  readonly goal_id: string | null;
  readonly goal_title: string | null;
  readonly goal_session_id: string | null;
  readonly operator_words: string | null;
}): { readonly fromChat?: SavedFromChat } =>
  row.goal_session_id === null
    ? {}
    : {
        fromChat: {
          goalId: row.goal_id ?? "",
          goalTitle: row.goal_title,
          goalSessionId: row.goal_session_id,
          words: row.operator_words ?? "",
        },
      };

const words = (text: string): string => text.replace(/\s+/gu, " ").trim();

/**
 * The approved record that says the same, word for word, where the new one would sit: on its
 * node, above it or on the whole target. Saving it again would tell every agent it twice.
 */
export const alreadySaid = <
  Row extends { readonly node_id: string | null; readonly text: string },
>(
  reach: Reach,
  rows: readonly Row[],
  text: string,
  nodeId: string | null,
): Row | undefined =>
  rows.find(
    (row) =>
      words(row.text) === words(text) &&
      reaches(reach, row.node_id, nodeId === null ? [] : [nodeId]),
  );
