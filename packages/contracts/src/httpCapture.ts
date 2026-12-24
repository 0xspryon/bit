/**
 * Reading a proof file as one HTTP exchange (round findpage, A14 P1).
 *
 * Workers write proof files as they like: a bare capture, a request and a response under
 * `=== … ===` rules, or Markdown with fenced blocks and prose around them. The page shows a
 * file's request and response apart, and its row says `GET /path → 200`, **only** when the
 * file itself says so without doubt: exactly one request line, or exactly one status line,
 * or one of each with the request first. Anything else — two exchanges in one file, prose, a
 * bare JSON body — is no exchange, and the page shows the file whole and plain. So is a file
 * with a response heading between its request and a status line the heading does not stand
 * directly over: the request's own response is under that heading, and the status may be
 * another's. A file only partly read is not for this function: the rest may hold a second
 * exchange.
 *
 * Nothing in the file is dropped but its Markdown fences: what is neither request nor
 * response comes back as `text`, in its place. The server reads a file's row with the same
 * function as the page splits its content with, so the two cannot disagree.
 */
import { Schema } from "effect";

/** What a proof row says of its file: the request line's method and target, and the status. */
export const HttpExchangeView = Schema.Struct({
  /** Null, with {@link path}, for a file that holds a response alone. */
  method: Schema.NullOr(Schema.String),
  /** The request target as the file has it: a path, or a whole URL. Untrusted text. */
  path: Schema.NullOr(Schema.String),
  /** Null for a file that holds a request alone. */
  status: Schema.NullOr(Schema.Int),
});
export type HttpExchangeView = typeof HttpExchangeView.Type;

/** One piece of a parsed file, in the file's order. */
export interface HttpCapturePart {
  readonly kind: "request" | "response" | "text";
  readonly text: string;
}

export interface HttpCapture extends HttpExchangeView {
  readonly parts: readonly HttpCapturePart[];
}

const REQUEST_LINE = /^([A-Z]{3,20}) (\S+) HTTP\/\d(?:\.\d)?\s*$/u;
const STATUS_LINE = /^HTTP\/\d(?:\.\d)? (\d{3})(?: .*)?$/u;
const FENCE = /^\s*(?:`{3,}|~{3,})/u;
/**
 * A worker's own line above a response: `=== response 8 ===`, `--- RESPONSE …`,
 * `## Response`, `RESPONSE:`. It must name the response and look like a heading, so a body's
 * last line is not taken for one.
 */
const RESPONSE_HEADING =
  /^\s*(?:(?:[=\-*_<>]{2,}|#{1,6}\s).*\bresponse\b.*|response\b[^{}"=&]{0,40}:?)\s*$/iu;

/** Lines `from`..`to` (exclusive) as text, without the blank lines around them. */
const textOf = (lines: readonly string[], from: number, to: number): string => {
  let start = from;
  let end = to;
  while (start < end && (lines[start] ?? "").trim() === "") start += 1;
  while (end > start && (lines[end - 1] ?? "").trim() === "") end -= 1;
  return lines.slice(start, end).join("\n");
};

/** The file's one exchange and what stands around it, or `undefined` when it holds none. */
export const parseHttpCapture = (content: string): HttpCapture | undefined => {
  const lines = content.split(/\r?\n/u);
  const requests: number[] = [];
  const statuses: number[] = [];
  for (const [index, line] of lines.entries())
    if (REQUEST_LINE.test(line)) requests.push(index);
    else if (STATUS_LINE.test(line)) statuses.push(index);
  if (requests.length > 1 || statuses.length > 1) return undefined;
  const requestAt = requests[0];
  const statusAt = statuses[0];
  if (requestAt === undefined && statusAt === undefined) return undefined;
  if (requestAt !== undefined && statusAt !== undefined && statusAt < requestAt)
    return undefined;

  // Where the request ends at the latest: at the worker's first heading of a response, which
  // belongs to neither block, or at the status line.
  let requestLimit = statusAt ?? lines.length;
  if (requestAt !== undefined)
    for (let at = requestAt + 1; at < requestLimit; at += 1)
      if (RESPONSE_HEADING.test(lines[at] ?? "")) requestLimit = at;
  if (
    statusAt !== undefined &&
    lines
      .slice(requestLimit, statusAt)
      .some(
        (line) =>
          line.trim() !== "" &&
          !FENCE.test(line) &&
          !RESPONSE_HEADING.test(line),
      )
  )
    return undefined;

  /** Where a block that starts at `start` ends: its closing fence, or `limit`. */
  const endOf = (start: number, limit: number): number => {
    let above = start - 1;
    while (above >= 0 && (lines[above] ?? "").trim() === "") above -= 1;
    if (above < 0 || !FENCE.test(lines[above] ?? "")) return limit;
    for (let at = start; at < limit; at += 1)
      if (FENCE.test(lines[at] ?? "")) return at;
    return limit;
  };

  const parts: HttpCapturePart[] = [];
  const add = (kind: HttpCapturePart["kind"], from: number, to: number) => {
    if (kind !== "text") {
      parts.push({ kind, text: textOf(lines, from, to) });
      return;
    }
    // The fences only mark where the blocks are, and the page marks them itself.
    const kept = lines.slice(from, to).filter((line) => !FENCE.test(line));
    const text = textOf(kept, 0, kept.length);
    if (text !== "") parts.push({ kind, text });
  };

  let from = 0;
  if (requestAt !== undefined) {
    add("text", 0, requestAt);
    from = endOf(requestAt, requestLimit);
    add("request", requestAt, from);
  }
  if (statusAt !== undefined) {
    add("text", from, statusAt);
    from = endOf(statusAt, lines.length);
    add("response", statusAt, from);
  }
  add("text", from, lines.length);

  const request =
    requestAt === undefined ? null : REQUEST_LINE.exec(lines[requestAt] ?? "");
  const status =
    statusAt === undefined ? null : STATUS_LINE.exec(lines[statusAt] ?? "");
  return {
    method: request?.[1] ?? null,
    path: request?.[2] ?? null,
    status: status?.[1] === undefined ? null : Number(status[1]),
    parts,
  };
};
