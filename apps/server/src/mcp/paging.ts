/**
 * Pages of a list read (ST4b, item 1): `list_observations` and `list_intents` answer in pages
 * that each arrive whole, as `read_node_observations` does.
 *
 * **Why pages.** Claude Code writes a tool answer of more than 50,000 characters to a file
 * and gives the model a 2,000-character preview of it (`TASK_BRIEFING_MAX_CHARS`' note). ST4
 * review 2 measured `list_observations` at 128,437 characters for 90 observations of the
 * size workers write, and ST3c review 2 `list_intents(include_finished)` at about 79,000 for
 * 200 intents: both came back as a preview, which is the read a fitted briefing's left-out
 * line sends the planner to.
 *
 * **What bounds a page.** A count (`limit`, {@link LIST_PAGE_DEFAULT} when not sent, at most
 * {@link LIST_PAGE_MAX}) and a size: a page stops before the entry that would take its
 * entries past {@link LIST_PAGE_MAX_CHARS} characters of JSON, whatever the limit, and
 * always carries at least one. Both are needed: an entry's size is the worker's or planner's
 * own text and has no bound here, so a count alone would not keep the answer whole.
 *
 * **The cursor is the reader's**, as on the node reads: nothing is kept per reader. Each
 * answer says how many entries remain after it and the call that returns the next page.
 */
import { isNullWord } from "@bit/contracts";

/** How many entries a page holds when `limit` is not sent. */
export const LIST_PAGE_DEFAULT = 25;
/** The most entries a page holds, whatever `limit` says. */
export const LIST_PAGE_MAX = 100;
/**
 * The most characters a page's entries take as JSON. Under Claude Code's 50,000 with room
 * for the answer's own fields and for escaping.
 */
export const LIST_PAGE_MAX_CHARS = 40_000;

/**
 * A count an agent sent, as `read_node_observations` takes one: absent, blank, null and the
 * word "null" are none; a whole number of at least `least`, as a number or digits; anything
 * else is `"invalid"`, for the caller to refuse in its own words.
 */
export const countArg = (
  value: unknown,
  least: number,
): number | undefined | "invalid" => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && (value.trim() === "" || isNullWord(value)))
    return undefined;
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/u.test(value.trim())
        ? Number(value.trim())
        : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed >= least ? parsed : "invalid";
};

/** A text argument: absent, blank, null and the word "null" are none; trimmed otherwise. */
export const textArg = (
  value: string | undefined | null,
): string | undefined =>
  value === undefined ||
  value === null ||
  value.trim() === "" ||
  isNullWord(value)
    ? undefined
    : value.trim();

/** The refusal sentence for a `limit` that is not one. */
export const limitRefusal = (value: unknown): string =>
  `limit is a whole number from 1, and ${JSON.stringify(value)} is not one; leave it out for a page of ${String(LIST_PAGE_DEFAULT)}. Nothing was read.`;

/**
 * The first `limit` of `entries` (default {@link LIST_PAGE_DEFAULT}, at most
 * {@link LIST_PAGE_MAX}) that fit {@link LIST_PAGE_MAX_CHARS} together; at least one when
 * there is one.
 */
export const pageOf = <T>(
  entries: readonly T[],
  limit: number | undefined,
  maxChars: number = LIST_PAGE_MAX_CHARS,
): readonly T[] => {
  const most = Math.min(limit ?? LIST_PAGE_DEFAULT, LIST_PAGE_MAX);
  const page: T[] = [];
  let size = 0;
  for (const entry of entries) {
    if (page.length >= most) break;
    const chars = JSON.stringify(entry).length + 1;
    if (page.length > 0 && size + chars > maxChars) break;
    page.push(entry);
    size += chars;
  }
  return page;
};
