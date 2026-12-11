/**
 * A worker's two report calls as rows of its transcript (findings loop F6b-2, A12 W7).
 *
 * `submit_report` reads as what it submitted — `Submitted the report · 3 markers · cites
 * req-5010, req-5011 · 3 proof files` — answered by its receipt, `Received · report R-12 ·
 * triage and review started.` Each `await_report_verdict` is its own row, named by what it
 * answered: `Waited for the verdict on R-12` → `Still reviewing.`, `R-12 returned by the
 * reviewer · 1 of 3` with the reviewer's notes quoted in full, `R-12 dismissed by the
 * triager · 2 of 3` with its reason, `R-13 accepted · stored as F-6, revision 1`, or `R-12 is
 * with the operator` once its review failed.
 *
 * Pure, and it never guesses: the words come from the call's own arguments and the tool's
 * own JSON answer. A call whose arguments or answer do not parse — the server caps both —
 * gets no title here, and the row stays the generic call signature and result line.
 */
import {
  MAX_REPORT_DISMISSALS,
  MAX_REPORT_RETURNS,
  shownToolName,
  type LiveItem,
} from "@bit/contracts";

/** A report call's row: its title, its one-line answer, a quoted note, and a tone. */
export interface ReportToolRow {
  readonly title: string;
  /**
   * The line after `→`. Null draws none — the title and the quote have said it — unless
   * the call failed, which keeps the row's generic `failed: …` line.
   */
  readonly answer: string | null;
  /** The reviewer's notes or the triager's reason, quoted in full. */
  readonly quote: string | null;
  /** "warning" for a report sent back or left with the operator, "success" for accepted. */
  readonly tone: "" | "warning" | "success";
}

/** The two report tools, by their bare names. */
export const REPORT_TOOLS: ReadonlySet<string> = new Set([
  "submit_report",
  "await_report_verdict",
]);

const objectOf = (json: string | null): Record<string, unknown> | undefined => {
  if (json === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const stringOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const plural = (count: number, one: string, many: string): string =>
  `${String(count)} ${count === 1 ? one : many}`;

/** "req-5010, req-5011" — at most four, then "and N more". */
const listed = (ids: readonly string[]): string =>
  ids.length <= 4
    ? ids.join(", ")
    : `${ids.slice(0, 4).join(", ")} and ${String(ids.length - 4)} more`;

/**
 * One field of a call's input that the replay shortened (the transcript keeps the first
 * 4000 characters of an input, then "… (shortened)"): its value when it is whole before
 * the cut, read by walking to its closing bracket; `undefined` when the cut falls inside
 * it, or it is not there. A long report body comes before none of the fields the title
 * counts only by luck of key order, so each is recovered on its own.
 */
const shortenedField = (text: string, key: string): unknown => {
  const at = text.indexOf(`"${key}":`);
  if (at < 0) return undefined;
  const start = at + key.length + 3;
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "[" || char === "{") depth += 1;
    else if (char === "]" || char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, index + 1)) as unknown;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
};

/** The fields the submit title counts, from a whole input or a shortened one. */
const submitFields = (
  json: string | null,
): Record<string, unknown> | undefined => {
  const whole = objectOf(json);
  if (whole !== undefined || json === null) return whole;
  const fields: Record<string, unknown> = {};
  for (const key of ["marker_results", "cited_requests", "proof_paths"]) {
    const value = shortenedField(json, key);
    if (value !== undefined) fields[key] = value;
  }
  return Object.keys(fields).length === 0 ? undefined : fields;
};

const submitTitle = (
  input: Record<string, unknown> | undefined,
  /** The call was refused: nothing was submitted, and the title says so (review 1, n3). */
  refused: boolean,
): string => {
  const lead = refused ? "Report refused" : "Submitted the report";
  if (input === undefined) return lead;
  const parts = [lead];
  const markers = input["marker_results"];
  if (Array.isArray(markers))
    parts.push(plural(markers.length, "marker", "markers"));
  const cited = input["cited_requests"];
  if (Array.isArray(cited)) {
    const ids = cited.filter(
      (each): each is string => typeof each === "string",
    );
    if (ids.length > 0) parts.push(`cites ${listed(ids)}`);
  }
  const proofs = input["proof_paths"];
  if (Array.isArray(proofs))
    parts.push(plural(proofs.length, "proof file", "proof files"));
  return parts.join(" · ");
};

const ofThree = (count: unknown, max: number): string =>
  typeof count === "number" ? ` · ${String(count)} of ${String(max)}` : "";

/**
 * A report call's row, or `undefined` for any other call. A report call whose answer is a
 * refusal has a row too: its title says it was refused, and the generic `failed: …` line
 * under it says why.
 */
export const reportToolRow = (
  call: Pick<LiveItem, "toolName" | "tool" | "headline" | "input"> | null,
  result: Pick<LiveItem, "output" | "outcome"> | null,
): ReportToolRow | undefined => {
  if (call === null) return undefined;
  const name = shownToolName(call.toolName ?? call.tool ?? call.headline);
  if (!REPORT_TOOLS.has(name)) return undefined;
  const input = objectOf(call.input);
  const output =
    result === null || result.outcome === "failed"
      ? undefined
      : objectOf(result.output);
  const reportId =
    stringOf(output?.["report_id"]) ?? stringOf(input?.["report_id"]);
  if (name === "submit_report") {
    const refused = result?.outcome === "failed";
    const title = submitTitle(submitFields(call.input), refused);
    if (output === undefined || reportId === undefined)
      return {
        title,
        answer: null,
        quote: null,
        tone: refused ? "warning" : "",
      };
    return {
      title,
      answer:
        output["replayed"] === true
          ? `Received again · report ${reportId} · the same submission, nothing new`
          : `Received · report ${reportId} · triage and review started.`,
      quote: null,
      tone: "",
    };
  }
  const about = reportId ?? "the report";
  if (output === undefined)
    return result === null
      ? {
          title: `Waiting for the verdict on ${about}`,
          answer: null,
          quote: null,
          tone: "",
        }
      : {
          title: `Waited for the verdict on ${about}`,
          answer: null,
          quote: null,
          tone: "",
        };
  const notes = stringOf(output["notes"]) ?? null;
  const next = stringOf(output["next"]) ?? "";
  switch (output["verdict"]) {
    case "still_reviewing":
      return {
        title: `Waited for the verdict on ${about}`,
        // F6c: the worker ends its turn, and bit parks the attempt until the verdict.
        answer:
          "Still reviewing. The worker ends its turn here; bit wakes this session with the verdict.",
        quote: null,
        tone: "",
      };
    case "returned":
      return {
        title: `${about} returned by ${next.startsWith("The operator") ? "you" : "the reviewer"}${ofThree(output["count"], MAX_REPORT_RETURNS)}`,
        answer: null,
        quote: notes,
        tone: "warning",
      };
    case "dismissed":
      return {
        title: `${about} dismissed by the triager${ofThree(output["count"], MAX_REPORT_DISMISSALS)}`,
        answer: null,
        quote: notes,
        tone: "warning",
      };
    case "accepted": {
      const finding = stringOf(output["finding_id"]);
      return {
        title: `${about} accepted${finding === undefined ? "" : ` · stored as ${finding}, revision 1`}`,
        answer:
          "Accepted. The finding and its report are stored; end the attempt.",
        quote: null,
        tone: "success",
      };
    }
    // Answered only before F6c: a failed review now answers still_reviewing, and the
    // worker is parked. An old transcript's row keeps what it was told then.
    case "with_operator":
      return {
        title: `${about} is with the operator · its check could not be completed`,
        answer:
          "Your part is done: end the attempt Inconclusive, report with the operator.",
        quote: null,
        tone: "warning",
      };

    default:
      return {
        title: `Waited for the verdict on ${about}`,
        answer: null,
        quote: null,
        tone: "",
      };
  }
};
