/**
 * The Event log's words and layout (A18, round obev), pure so a test reads them without a
 * DOM: the day line, the clock time, the burst grouping by cause, and what the Kind button
 * says.
 */
import {
  EVENT_GROUP_LABELS,
  eventGroupOf,
  type EventCause,
  type EventGroup,
  type EventRowView,
} from "@bit/contracts";

/** The day a timestamp falls on, in the reader's time zone, as a key. */
export const dayKey = (at: number): string => {
  const date = new Date(at);
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1)}-${String(date.getDate())}`;
};

/** "Today · 21 Dec", "Yesterday · 20 Dec", "Mon · 15 Dec", "3 Nov 2025" past this year. */
export const dayLine = (at: number, now: number): string => {
  const date = new Date(at);
  const dayMonth = date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
  });
  if (dayKey(at) === dayKey(now)) return `Today · ${dayMonth}`;
  if (dayKey(at) === dayKey(now - 86_400_000)) return `Yesterday · ${dayMonth}`;
  if (date.getFullYear() !== new Date(now).getFullYear())
    return date.toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  return `${date.toLocaleDateString("en-GB", { weekday: "short" })} · ${dayMonth}`;
};

/** "14:06:12": a log is read against the clock. */
export const clockTime = (at: number): string =>
  new Date(at).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

/** Two causes are the same when they name the same actor (and round or attempt). */
export const sameCause = (a: EventCause, b: EventCause): boolean =>
  a.kind === b.kind &&
  (a.roundId ?? "") === (b.roundId ?? "") &&
  (a.attemptId ?? "") === (b.attemptId ?? "");

/** One row as the page lays it out. */
export interface EventLine {
  readonly event: EventRowView;
  /** The day line above it, when it starts a day. */
  readonly day?: string | undefined;
  /**
   * Where it sits in a burst of consecutive rows with one cause (E4): the first names the
   * cause, the rest are tied to it by the bar and leave it out. `single` is no burst.
   */
  readonly burst: "single" | "first" | "inner" | "last";
}

/** The fewest rows in a row with one cause that read as a burst. */
export const BURST_MIN = 3;

/**
 * The page's rows with their day lines and bursts. A burst is cut by a day line, and only
 * a cause that is someone's — a round, an attempt, the goal agent, the importer, you — is
 * grouped: bit's own rows stay apart, since "bit" is no one in particular.
 */
export const eventLines = (
  events: readonly EventRowView[],
  now: number,
): readonly EventLine[] => {
  const lines: EventLine[] = [];
  let index = 0;
  while (index < events.length) {
    const first = events[index];
    if (first === undefined) break;
    const day = dayKey(first.recordedAt);
    let end = index + 1;
    while (end < events.length) {
      const next = events[end];
      if (
        next === undefined ||
        first.cause.kind === "bit" ||
        !sameCause(first.cause, next.cause) ||
        dayKey(next.recordedAt) !== day
      )
        break;
      end += 1;
    }
    const run = end - index;
    for (let at = index; at < end; at += 1) {
      const event = events[at];
      if (event === undefined) continue;
      const previous = events[at - 1];
      const startsDay =
        previous === undefined || dayKey(previous.recordedAt) !== day;
      lines.push({
        event,
        ...(startsDay ? { day: dayLine(event.recordedAt, now) } : {}),
        burst:
          run < BURST_MIN
            ? "single"
            : at === index
              ? "first"
              : at === end - 1
                ? "last"
                : "inner",
      });
    }
    index = end;
  }
  return lines;
};

/** What the Kind button says (E7): All kinds; up to two names; or a count. */
export const kindButtonLabel = (groups: readonly EventGroup[]): string =>
  groups.length === 0
    ? "All kinds"
    : groups.length <= 2
      ? groups.map((group) => EVENT_GROUP_LABELS[group]).join(", ")
      : `${String(groups.length)} kinds`;

/** The no-match sentence (E6), repeating the filters in words. */
export const noEventMatch = (
  q: string,
  groups: readonly EventGroup[],
): string => {
  const words = q.trim();
  const where =
    groups.length === 0
      ? ""
      : ` in ${groups.map((group) => EVENT_GROUP_LABELS[group]).join(", ")}`;
  return words === ""
    ? `Nothing${where === "" ? "" : where} on this target yet.`
    : `Nothing${where} matches “${words}”.`;
};

/** A count the way the page writes it: "1,284 events", "0 of 1,284". */
export const countText = (n: number): string => n.toLocaleString("en-GB");

/** Which of an event's About links its row shows. */
export interface AboutShown {
  readonly goal: boolean;
  readonly intent: boolean;
  readonly attempt: boolean;
  readonly observation: boolean;
}

/**
 * The links a row's About cell shows, as the canvas draws them per kind (E1): a triage
 * event names its goal and observation, an asset its attempt, an event about an
 * observation its goal, attempt and observation, and any other its goal, intent and
 * attempt. Four links never fit the cell — the goal and the intent came out as one letter
 * each — and the expanded row still lists every id.
 */
export const aboutShown = (event: EventRowView): AboutShown => {
  const { goal, intent, attempt, observation } = event.about;
  const group = eventGroupOf(event.kind);
  if (group === "triage")
    return {
      goal: goal !== null,
      intent: false,
      attempt: observation === null && attempt !== null,
      observation: observation !== null,
    };
  if (group === "assets" && attempt !== null)
    return { goal: false, intent: false, attempt: true, observation: false };
  if (observation !== null)
    return {
      goal: goal !== null,
      intent: false,
      attempt: attempt !== null,
      observation: true,
    };
  return {
    goal: goal !== null,
    intent: intent !== null && goal !== null,
    attempt: attempt !== null,
    observation: false,
  };
};
