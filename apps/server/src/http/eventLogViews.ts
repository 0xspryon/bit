/**
 * The Event log as the browser reads it (A18, round obev): one stored event as an
 * {@link EventRowView}. Pure: the route does the reading.
 *
 * - **Who caused it** comes from the caller scope (`<target>/<rest>`): `operator` is You,
 *   `round/…` (and a round's challenger or butler stage) a planner round, `goal/…` the goal
 *   agent, `import/…` the scope importer, an attempt id that attempt, and none at all bit.
 *   A round's own `plan.round.*` and an attempt's `attempt.settled` have no caller — bit
 *   writes them — and are drawn under the round or the attempt they are about, from the
 *   payload's `roundId` / `attemptId` (the canvas draws them so).
 * - **What it is about**: up to one goal, intent, attempt and observation, from the columns
 *   first, then the payload, then the subject; the goal from the intent, the attempt or the
 *   round when the event names none.
 * - **Details**: the few chips review 2's table lists per kind, and every scalar pair of the
 *   payload for the expanded row — never JSON.
 */
import {
  INCONCLUSIVE_REASON_LABELS,
  GOAL_PAUSER_WORDS,
  TRIAGE_CAUSE_LABELS,
  type EventAbout,
  type EventCause,
  type EventPair,
  type EventRowView,
  type InconclusiveReason,
  type TriageCause,
  RECORDED_OPTION_LABELS,
} from "@bit/contracts";

import type { StoredEventRow, StoredEventsPage } from "../persistence/store";

type Payload = Readonly<Record<string, unknown>>;

const payloadOf = (event: StoredEventRow): Payload =>
  event.payload !== null &&
  typeof event.payload === "object" &&
  !Array.isArray(event.payload)
    ? (event.payload as Payload)
    : {};

const text = (payload: Payload, key: string): string | undefined => {
  const value = payload[key];
  return typeof value === "string" && value !== "" ? value : undefined;
};

/**
 * Who caused an event, without the names (the route adds the round's number and the
 * attempt's worker definition). Exported for its test: `goal/…` is the goal agent's.
 */
export const causeOf = (
  targetId: string,
  event: Pick<StoredEventRow, "callerScope" | "kind" | "payload">,
): EventCause => {
  const scope = event.callerScope;
  if (scope === null || scope === "") {
    const payload = payloadOf(event as StoredEventRow);
    const roundId = text(payload, "roundId");
    if (event.kind.startsWith("plan.round.") && roundId !== undefined)
      return { kind: "round", roundId };
    const attemptId = text(payload, "attemptId");
    if (event.kind === "attempt.settled" && attemptId !== undefined)
      return { kind: "attempt", attemptId };
    return { kind: "bit" };
  }
  const prefix = `${targetId}/`;
  const rest = scope.startsWith(prefix) ? scope.slice(prefix.length) : scope;
  const [head = "", second = ""] = rest.split("/");
  if (rest === "operator") return { kind: "operator" };
  if (head === "round" || head === "challenger" || head === "butler")
    return second === ""
      ? { kind: "round" }
      : { kind: "round", roundId: second };
  if (head === "goal") return { kind: "goal_agent" };
  if (head === "import") return { kind: "import" };
  if (head === "triage" || head === "review") return { kind: "bit" };
  return { kind: "attempt", attemptId: rest };
};

/** One chip's text, cut to a row's width. */
const chip = (value: string): string =>
  value.length > 64 ? `${value.slice(0, 63)}…` : value;

const outcomeWords = (value: string | undefined): string | undefined =>
  value?.replace(/^completed_/u, "").replace(/_/gu, " ");

const reasonLabel = (value: string | undefined): string | undefined =>
  value === undefined
    ? undefined
    : (INCONCLUSIVE_REASON_LABELS[value as InconclusiveReason] ?? value);

/** Who paused a goal, in words: a round's agent, or bit; the recorded word for any other. */
const pauserWords = (agent: string): string =>
  (GOAL_PAUSER_WORDS as Readonly<Record<string, string>>)[agent] ?? agent;

/**
 * The kind's few detail chips (design review 2, "Kind → details"): only fields the kind
 * records. `definitionOf` names an attempt's worker definition, for a message's "to …".
 */
export const chipsOf = (
  kind: string,
  payload: Payload,
  definitionOf: (attemptId: string) => string | null | undefined,
): readonly string[] => {
  const words = (...values: (string | undefined | null | false)[]) =>
    values.flatMap((value) =>
      typeof value === "string" && value !== "" ? [chip(value)] : [],
    );
  const number = (key: string): number | undefined => {
    const value = payload[key];
    return typeof value === "number" && Number.isFinite(value)
      ? value
      : undefined;
  };
  /** The last segment of each path a list holds. */
  const segments = (key: string): string => {
    const value = payload[key];
    return Array.isArray(value)
      ? value.map((each) => String(each).split("/").at(-1) ?? "").join(", ")
      : "";
  };
  /** A node's path without its host, which would push the rest out of a chip. */
  const underHost = (key: string): string => {
    const path = text(payload, key) ?? "";
    return path.slice(Math.max(0, path.indexOf("/")));
  };
  switch (kind) {
    // Who, what, and what it became (round graphids); the whole paths are in the pairs.
    case "surface.merged":
      return words(
        payload["by"] === "butler" && "by the butler",
        segments("merged"),
        `→ ${underHost("into")}`,
      );
    case "surface.split":
      return words(segments("into"), `out of ${underHost("template")}`);
    case "goal.added":
      return words(text(payload, "title"));
    case "goal.paused":
    case "goal.resumed": {
      const from = text(payload, "from");
      const to = text(payload, "to");
      // Who paused it when an agent did, and its reason (round savepause1).
      const agent = text(payload, "by");
      return from === undefined || to === undefined
        ? []
        : words(
            `${from} → ${to}`,
            agent !== undefined && `by ${pauserWords(agent)}`,
            text(payload, "reason"),
          );
    }
    case "goal.yolo_on":
      return words(
        text(payload, "by") === "chat" ? "in the goal chat" : "with the switch",
      );
    case "observation.triage.unchecked":
    case "report.unchecked":
      return words(text(payload, "reason"));
    case "goal.ended":
      return words(
        outcomeWords(text(payload, "status")),
        text(payload, "reason"),
      );
    case "goal.wound_down": {
      const forced = number("forceStopped") ?? 0;
      return words(
        text(payload, "why"),
        forced > 0 && `${String(forced)} force-stopped`,
      );
    }
    case "plan.round.started": {
      const budget = number("budget");
      return budget === undefined ? [] : words(`budget ${String(budget)}`);
    }
    case "plan.round.settled":
      return words(
        text(payload, "status"),
        outcomeWords(text(payload, "disposition")),
      );
    case "plan.question.asked":
      return words("to you");
    case "plan.round.steered":
      return words(text(payload, "urgency"));
    case "plan.order.set": {
      const listed = payload["intentIds"];
      const count = Array.isArray(listed) ? listed.length : 0;
      return words(
        count === 0
          ? "cleared"
          : `${String(count)} intent${count === 1 ? "" : "s"}`,
        text(payload, "reason"),
      );
    }
    case "intent.added":
      return words(text(payload, "kind"));
    // A waiting intent withdrawn says so; a draft closed is the row's own words.
    case "intent.closed_by_planner":
      return words(
        payload["withdrawn"] === true && "withdrawn before it started",
        text(payload, "reason"),
      );
    case "intent.goal_message": {
      const attemptId = text(payload, "attemptId");
      const to = attemptId === undefined ? undefined : definitionOf(attemptId);
      return words(
        to === undefined || to === null ? undefined : `to ${to}`,
        payload["critical"] === true && "critical",
      );
    }
    case "intent.attempt_ended":
      return words(
        text(payload, "verdict"),
        reasonLabel(text(payload, "inconclusiveReason")),
      );
    case "intent.completed":
      return words(outcomeWords(text(payload, "outcome")));
    case "attempt.started":
      return words(text(payload, "definitionId"), text(payload, "modelId"));
    case "attempt.settled":
      return words(text(payload, "status"));
    case "observation.recorded":
      return words(
        text(payload, "outcome"),
        reasonLabel(text(payload, "inconclusiveReason")),
      );
    case "connection.withdrawn":
      return words(text(payload, "reached"), text(payload, "reason"));
    case "permission.set":
      return words(
        text(payload, "service") ?? "the whole target",
        (RECORDED_OPTION_LABELS as Readonly<Record<string, string>>)[
          text(payload, "option") ?? ""
        ] ?? "Follows the target",
      );
    case "observation.triage.started": {
      const cited = number("citedRequests");
      return cited === undefined
        ? []
        : words(`${String(cited)} cited request${cited === 1 ? "" : "s"}`);
    }
    case "observation.triage.pending": {
      const cause = text(payload, "cause");
      return words(
        cause === undefined
          ? undefined
          : (TRIAGE_CAUSE_LABELS[cause as TriageCause] ?? cause),
      );
    }
    case "asset.recorded":
    case "asset.imported":
      return words(text(payload, "kind"), text(payload, "identity"));
    case "scope.entry.added":
    case "scope.entry.removed": {
      const parts = [
        text(payload, "effect"),
        text(payload, "kind"),
        text(payload, "value"),
      ].filter((each): each is string => each !== undefined);
      return parts.length === 0 ? [] : words(parts.join(" · "));
    }
    case "scope.host.labelled":
    case "scope.host.label.cleared":
      return words(text(payload, "host"), text(payload, "state"));
    case "scope.asset.labelled":
    case "scope.asset.label.cleared":
      return words(text(payload, "identity"), text(payload, "state"));
    default:
      return [];
  }
};

/** The most characters one expanded value shows. */
const PAIR_VALUE_MAX = 600;

/**
 * Every pair of a payload, as text, for the expanded row (A18 E3): bit's own key names,
 * scalars as they are, a list of scalars joined, anything nested as how many it holds.
 */
export const pairsOf = (payload: Payload): readonly EventPair[] =>
  Object.entries(payload).flatMap(([key, value]): EventPair[] => {
    const shown =
      value === null
        ? "none"
        : typeof value === "string" ||
            typeof value === "number" ||
            typeof value === "boolean"
          ? String(value)
          : Array.isArray(value)
            ? value.every(
                (each) =>
                  typeof each === "string" ||
                  typeof each === "number" ||
                  typeof each === "boolean",
              )
              ? value.length === 0
                ? "none"
                : value.map(String).join(", ")
              : `${String(value.length)} ${value.length === 1 ? "entry" : "entries"}`
            : `${String(Object.keys(value as object).length)} fields`;
    return [
      {
        key,
        value:
          shown.length > PAIR_VALUE_MAX
            ? `${shown.slice(0, PAIR_VALUE_MAX - 1)}…`
            : shown,
      },
    ];
  });

/** One stored event as the page's row. */
export const eventRowView = (
  targetId: string,
  page: StoredEventsPage,
  event: StoredEventRow,
): EventRowView => {
  const payload = payloadOf(event);
  const bare = causeOf(targetId, event);
  const cause: EventCause =
    bare.kind === "round" && bare.roundId !== undefined
      ? (() => {
          const round = page.rounds.get(bare.roundId);
          return round === undefined
            ? bare
            : { ...bare, roundNumber: round.number };
        })()
      : bare.kind === "attempt" && bare.attemptId !== undefined
        ? {
            ...bare,
            definitionId:
              page.attempts.get(bare.attemptId)?.definitionId ?? null,
          }
        : bare;

  const subject = event.subjectId;
  const intentId =
    event.intentId ??
    text(payload, "intentId") ??
    (event.kind.startsWith("intent.") && page.intents.has(subject)
      ? subject
      : undefined);
  const attemptId =
    event.attemptId ??
    text(payload, "attemptId") ??
    (event.kind.startsWith("attempt.") ? subject : undefined);
  const observationId =
    text(payload, "observationId") ??
    (event.kind === "observation.recorded" ? subject : undefined);
  const roundId =
    text(payload, "roundId") ??
    (bare.kind === "round" ? bare.roundId : undefined);
  const intent =
    intentId === undefined ? undefined : page.intents.get(intentId);
  const attempt =
    attemptId === undefined ? undefined : page.attempts.get(attemptId);
  const goalId =
    text(payload, "goalId") ??
    (event.kind.startsWith("goal.") && page.goals.has(subject)
      ? subject
      : undefined) ??
    intent?.goalId ??
    attempt?.goalId ??
    (roundId === undefined ? undefined : page.rounds.get(roundId)?.goalId) ??
    undefined;
  const goalTitle = goalId === undefined ? undefined : page.goals.get(goalId);
  const sequence =
    observationId === undefined
      ? undefined
      : page.observations.get(observationId);

  const about: EventAbout = {
    goal:
      goalId === undefined || goalTitle === undefined
        ? null
        : { goalId, title: goalTitle },
    intent:
      intentId === undefined || intent === undefined
        ? null
        : { intentId, question: intent.question },
    attempt:
      attemptId === undefined || attempt === undefined
        ? null
        : { attemptId, definitionId: attempt.definitionId },
    observation:
      observationId === undefined || sequence === undefined
        ? null
        : { observationId, sequence },
  };

  return {
    eventId: event.eventId,
    sequence: event.sequence,
    kind: event.kind,
    recordedAt: event.recordedAt,
    cause,
    about,
    chips: chipsOf(
      event.kind,
      payload,
      (id) => page.attempts.get(id)?.definitionId,
    ),
    pairs: pairsOf(payload),
  };
};
