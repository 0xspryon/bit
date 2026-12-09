/**
 * Pages of a list read (ST4b, item 1): `list_observations`, `list_intents` and
 * `list_open_questions` answer in pages that each arrive whole, as `read_node_observations`
 * does — oldest first, after an id the page before answered ({@link pageAfter}, fix 1).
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
 * always carries at least one: an entry too long for a page on its own is listed alone and
 * cut, saying so ({@link cutToFit}). Both are needed: an entry's size is the worker's or
 * planner's own text and has no bound here, so a count alone would not keep the answer whole.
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

/**
 * `limit` as a list read takes it (ST4b fix 1, RV-N4): a whole number from 1 to
 * {@link LIST_PAGE_MAX}, or none; anything else, a number over the most included, is
 * `"invalid"` — refused rather than clamped without a word, as the descriptions say "1 to
 * 100".
 */
export const limitArg = (value: unknown): number | undefined | "invalid" => {
  const limit = countArg(value, 1);
  return typeof limit === "number" && limit > LIST_PAGE_MAX ? "invalid" : limit;
};

/** The refusal sentence for a `limit` that is not one. */
export const limitRefusal = (value: unknown): string =>
  `limit is a whole number from 1 to ${String(LIST_PAGE_MAX)}, and ${JSON.stringify(value)} is not one; leave it out for a page of ${String(LIST_PAGE_DEFAULT)}. Nothing was read.`;

/** `after` and `limit` as the list reads take them, or the sentence that refuses them. */
export const pageArgs = (input: {
  readonly after?: string | null | undefined;
  readonly limit?: unknown;
}):
  | { readonly after?: string; readonly limit?: number }
  | { readonly refusal: string } => {
  const limit = limitArg(input.limit);
  if (limit === "invalid") return { refusal: limitRefusal(input.limit) };
  const after = textArg(input.after);
  return {
    ...(after === undefined ? {} : { after }),
    ...(limit === undefined ? {} : { limit }),
  };
};

/** What each list read pages through, as its refusal and its next-page line name it. */
export type ListedThing = "observation" | "intent" | "question" | "finding";

const NOT_ONE_OF: Record<ListedThing, string> = {
  observation: "an observation of goal %s or of a goal it reads",
  intent: "an intent of goal %s",
  question: "a question of goal %s",
  // Findings are the target's, not one goal's (findings loop F6a): %s is the target.
  finding: "a finding of target %s",
};

/**
 * What becomes of a kept cursor when the entry it names is dismissed (Follow-ups D, RV-N4):
 * a dismissed observation, and the questions it raised, leave the list, so a cursor that
 * names one is refused like a made-up one. Intents are never dismissed; they have none.
 */
const DISMISSED_CURSOR: Record<ListedThing, string | undefined> = {
  observation:
    "A cursor stops working once the observation it names is dismissed: it is refused, and you read again from the first page.",
  question:
    "A cursor stops working once the observation that raised its question is dismissed: it is refused, and you read again from the first page.",
  intent: undefined,
  // A withdrawn finding stays listed (findings loop F6a), so its cursor keeps working.
  finding: undefined,
};

/**
 * The refusal for an `after` that names none of what the read lists (ST4b fix 1, RV-L2):
 * the three reads' one sentence, the noun apart, and what a dismissal does to a kept cursor.
 */
export const unknownCursorRefusal = (
  what: ListedThing,
  after: string,
  goalId: string,
): string =>
  `'${after}' is not ${NOT_ONE_OF[what].replace("%s", goalId)}: after takes the cursor a page answered, and a cursor cannot be guessed.${DISMISSED_CURSOR[what] === undefined ? "" : ` If a page answered it, what it named has been dismissed since.`} Leave it out for the first page. Nothing was read.`;

/**
 * How the three list reads describe their pages, one paragraph with the noun apart (ST4b
 * review 2: one cursor name across the three; ST5 F3: what remains is the newer ones).
 */
export const listPagingLines = (what: ListedThing): readonly string[] => {
  const dismissed = DISMISSED_CURSOR[what];
  return [
    "It answers in pages, oldest first, each small enough to read in one piece:",
    `${String(LIST_PAGE_DEFAULT)} ${what}s unless you send limit (at most ${String(LIST_PAGE_MAX)}), fewer when they are long.`,
    "total says how many there are, remaining how many come after this page — the",
    "NEWER ones. While any remain, next says how many and gives the exact call for the",
    "next page: the same call with after set to cursor, the last one this page lists.",
    `Keep the last cursor: a later call with after set to it lists only the ${what}s`,
    "that came after it.",
    ...(dismissed === undefined ? [] : [dismissed]),
  ];
};

/**
 * The one line a read that stopped before the end answers (ST5 F3): how many more there
 * are, that they are the **newer** ones — every read here lists the oldest first, so what a
 * reader that stops early misses is the newest work — and the exact call that returns the
 * next page. ST5 measured every planner and Sonnet 5.5 worker stopping at a node read's
 * first page while the answer said only `returned` against `new_since_cursor`.
 */
export const morePageLine = (
  remaining: number,
  what: ListedThing,
  call: string,
): string =>
  `${String(remaining)} more ${what}${remaining === 1 ? " is" : "s are"} not in this answer, ${remaining === 1 ? "newer" : "all newer"} than the ones here (this read lists the oldest first): call ${call} for the next page.`;

/** Below this a text is not cut to fit a page: the entry is long for another reason. */
const CUT_LEAST = 400;

/**
 * An entry too long for a page on its own (ST4b fix 1, RV-L4, RV-N2), with its longest
 * texts cut, the longest first, until its JSON fits `maxChars`. Each cut text ends saying
 * how much was cut and `wholeRead`, the read that returns it whole. The entry's ids and
 * short fields are never cut. A copy; the entry is not changed.
 */
export const cutToFit = <T>(
  entry: T,
  maxChars: number,
  wholeRead: string,
): T => {
  const copy = structuredClone(entry) as unknown;
  const size = () => JSON.stringify(copy).length + 1;
  for (let round = 0; round < 64 && size() > maxChars; round += 1) {
    const longest = longestText(copy);
    if (longest === undefined || longest.text.length < CUT_LEAST) break;
    const note = ` … [${String(longest.text.length)} characters, cut here because this entry is too long for one page: ${wholeRead}]`;
    const keep = Math.max(
      CUT_LEAST / 2,
      longest.text.length - (size() - maxChars) - note.length - 64,
    );
    longest.holder[longest.key] = `${longest.text.slice(0, keep)}${note}`;
  }
  return copy as T;
};

/** The longest string inside a JSON value, with where it sits. */
const longestText = (
  value: unknown,
):
  | {
      readonly holder: Record<string | number, unknown>;
      readonly key: string | number;
      readonly text: string;
    }
  | undefined => {
  let found:
    | {
        holder: Record<string | number, unknown>;
        key: string | number;
        text: string;
      }
    | undefined;
  const visit = (holder: Record<string | number, unknown>) => {
    for (const [key, inner] of Object.entries(holder)) {
      if (typeof inner === "string") {
        if (found === undefined || inner.length > found.text.length)
          found = { holder, key, text: inner };
      } else if (typeof inner === "object" && inner !== null)
        visit(inner as Record<string | number, unknown>);
    }
  };
  if (typeof value === "object" && value !== null)
    visit(value as Record<string | number, unknown>);
  return found;
};

/**
 * The first `limit` of `entries` (default {@link LIST_PAGE_DEFAULT}, at most
 * {@link LIST_PAGE_MAX}) that fit {@link LIST_PAGE_MAX_CHARS} together. **Never empty while
 * an entry remains** (ST4b fix 1, RV-L4): a first entry too long for a page on its own is
 * listed alone, cut by {@link cutToFit} with `wholeRead`'s words.
 */
export const pageOf = <T>(
  entries: readonly T[],
  limit: number | undefined,
  wholeRead: (entry: T) => string,
): readonly T[] => {
  const most = Math.min(limit ?? LIST_PAGE_DEFAULT, LIST_PAGE_MAX);
  const page: T[] = [];
  let size = 0;
  for (const entry of entries) {
    if (page.length >= most) break;
    const chars = JSON.stringify(entry).length + 1;
    if (page.length === 0 && chars > LIST_PAGE_MAX_CHARS)
      return [cutToFit(entry, LIST_PAGE_MAX_CHARS, wholeRead(entry))];
    if (size + chars > LIST_PAGE_MAX_CHARS) break;
    page.push(entry);
    size += chars;
  }
  return page;
};

/**
 * One page of `all` — oldest first, as every list read keeps it — after the entry whose key
 * is `after` (ST4b fix 1: one paging for the three list reads). `keep` filters what is
 * listed and counted; `after` is found in all of `all`, so an entry that left the filter
 * between pages still marks the place. Undefined when `after` names no entry.
 *
 * An entry that arrives between pages comes after every one already there, so it is
 * listed once, on a later page — which holds only while `all` is oldest first (RV-M1).
 *
 * The answer's page fields, the same in the three reads:
 * - `cursor` is the last listed entry's key or, when nothing was listed, the `after` that
 *   was sent (RV-L4): a read for what is new answers the place it was asked from. One name
 *   for the three (ST4b review 2); it is kept on the last page too.
 * - `next` is {@link morePageLine} while entries remain — `call` given the next page's
 *   arguments, the limit that was sent carried over — and null on the last page.
 */
export const pageAfter = <T>(
  all: readonly T[],
  keyOf: (entry: T) => string,
  page: { readonly after?: string; readonly limit?: number },
  options: {
    readonly keep?: (entry: T) => boolean;
    readonly wholeRead: (entry: T) => string;
    readonly what: ListedThing;
    /** The read's call around its next page's arguments: `after: "…"` and any limit. */
    readonly call: (args: string) => string;
  },
) => {
  const from =
    page.after === undefined
      ? 0
      : all.findIndex((entry) => keyOf(entry) === page.after) + 1;
  if (from === 0 && page.after !== undefined) return undefined;
  const keep = options.keep ?? (() => true);
  const rest = all.slice(from).filter(keep);
  const listed = pageOf(rest, page.limit, options.wholeRead);
  const last = listed.at(-1);
  const remaining = rest.length - listed.length;
  return {
    listed,
    total: all.filter(keep).length,
    returned: listed.length,
    remaining,
    cursor: last === undefined ? (page.after ?? null) : keyOf(last),
    next:
      remaining === 0 || last === undefined
        ? null
        : morePageLine(
            remaining,
            options.what,
            options.call(
              `after: ${JSON.stringify(keyOf(last))}${page.limit === undefined ? "" : `, limit: ${String(page.limit)}`}`,
            ),
          ),
  };
};
