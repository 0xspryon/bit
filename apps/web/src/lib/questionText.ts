/**
 * A question as it is scanned (round intentgroups): a planner's question carries its whole
 * plan, a thousand characters and more, and a row or a list shows only what is asked. Pure
 * text; nothing here is markup.
 */

/** A full stop that belongs to a short form, or to a step's number, and ends no sentence. */
const NOT_AN_END =
  /(?:^|[\s("'‘“[])(?:e\.g|i\.e|etc|vs|cf|approx|no|incl|resp|\d{1,2})\.$/iu;

/** Where the first sentence of `text` ends: after its ".", "!" or before a line break. */
const sentenceEnd = (text: string): number => {
  for (const found of text.matchAll(/[.!](?=\s|$)|\n/gu)) {
    if (found[0] === "\n") return found.index;
    const end = found.index + 1;
    if (found[0] === "." && NOT_AN_END.test(text.slice(0, end))) continue;
    return end;
  }
  return text.length;
};

/**
 * What a question asks, and the rest of it. The headline is the text up to the first "?"
 * followed by a space or the end — a "?" inside an address (`?cb=1`) is neither — else the
 * first sentence.
 */
export const questionParts = (
  question: string,
): { readonly headline: string; readonly rest: string } => {
  const text = question.trim();
  const asked = /\?(?=\s|$)/u.exec(text);
  const end = asked === null ? sentenceEnd(text) : asked.index + 1;
  return { headline: text.slice(0, end), rest: text.slice(end).trim() };
};

/** A stretch of a question's rest: a paragraph, or numbered steps. */
export type QuestionBlock =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "steps"; readonly steps: readonly string[] };

const paragraphs = (text: string): readonly QuestionBlock[] =>
  text
    .split(/\n+/u)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => ({ kind: "text", text: line }));

/**
 * The rest of a question to read: its paragraphs, and as steps what it numbers itself —
 * "1. … 2. …", "1) …" or "(1) …", on one line or on several, counting up from 1. The last
 * step ends with its line.
 */
export const questionBlocks = (rest: string): readonly QuestionBlock[] => {
  const marks: { readonly at: number; readonly from: number }[] = [];
  for (const found of rest.matchAll(/(?:^|\s)\(?(\d{1,2})[.)]\s+/gu))
    if (Number(found[1]) === marks.length + 1)
      marks.push({ at: found.index, from: found.index + found[0].length });
  const first = marks[0];
  if (first === undefined || marks.length < 2) return paragraphs(rest);
  const last = marks[marks.length - 1]?.from ?? 0;
  const lineEnd = rest.indexOf("\n", last);
  const end = lineEnd === -1 ? rest.length : lineEnd;
  return [
    ...paragraphs(rest.slice(0, first.at)),
    {
      kind: "steps",
      steps: marks.map((mark, index) =>
        rest.slice(mark.from, marks[index + 1]?.at ?? end).trim(),
      ),
    },
    ...paragraphs(rest.slice(end)),
  ];
};

/** `text` cut where it holds `query`, whatever the case, so that a match can be marked. */
export const matchParts = (
  text: string,
  query: string,
): readonly { readonly text: string; readonly match: boolean }[] => {
  const find = query.trim().toLowerCase();
  const parts: { text: string; match: boolean }[] = [];
  let from = 0;
  for (;;) {
    const at = find === "" ? -1 : text.toLowerCase().indexOf(find, from);
    if (at === -1) break;
    if (at > from) parts.push({ text: text.slice(from, at), match: false });
    from = at + find.length;
    parts.push({ text: text.slice(at, from), match: true });
  }
  if (from < text.length) parts.push({ text: text.slice(from), match: false });
  return parts;
};
