/**
 * The Observations page's words (A17, round obev), pure so a test reads them without a DOM:
 * the outcome filter's options, a row's triage line in bit's words, the contested warning,
 * and the no-match sentence that repeats the filters.
 */
import type {
  ObservationActor,
  ObservationOutcomeFilter,
  ObservationRelationship,
  ObservationTriageState,
  TargetObservationDetail,
} from "@bit/contracts";

import { clockText } from "./dates";
import type { Place } from "./place";
import { triageWord } from "./triageWords";

/** The outcome filter (O1, O8; review 2: "Triage pending", not "Check pending"). */
export const OUTCOME_OPTIONS: readonly {
  readonly id: ObservationOutcomeFilter | "";
  readonly label: string;
}[] = [
  { id: "", label: "All" },
  { id: "positive", label: "Positive" },
  { id: "negative", label: "Negative" },
  { id: "inconclusive", label: "Inconclusive" },
  { id: "triage_pending", label: "Triage pending" },
];

/**
 * A positive's triage under its pill, in bit's words: "valid", "marked valid by you",
 * "pending · timed out", "being checked", "dismissed by you · <reason>".
 */
export const triageLine = (triage: ObservationTriageState): string => {
  const word = triageWord(triage);
  return triage.status === "dismissed" && triage.reason !== null
    ? `${word} · ${triage.reason}`
    : word;
};

/**
 * A cited request's id as the page shows it: the proxy's numeric ids read "#344", and an id
 * a worker named itself ("curl-2") is shown as written, not as "#curl-2".
 */
export const requestLabel = (caidoId: string): string =>
  /^\d+$/.test(caidoId) ? `#${caidoId}` : caidoId;

/**
 * A request's id as the observation's own page shows it (A19): with no "#", which is an
 * observation's number there. Workers write evidence either way, "#344" or "344".
 */
export const plainRequestId = (caidoId: string): string =>
  caidoId.replace(/^#(?=\d+$)/u, "");

/**
 * A valid positive's warning when its attempt's result was later dismissed over a request
 * it cites (review 2): "Contested: you dismissed the result over #344." `label` is how the
 * place it is shown in writes a request.
 */
export const contestedLine = (
  contested: NonNullable<ObservationTriageState["contested"]>,
  label: (caidoId: string) => string = requestLabel,
): string =>
  `Contested: ${contested.decidedBy === "operator" ? "you" : "the triager"} dismissed the result over ${
    contested.requestIds.length === 0
      ? "a request it cites"
      : contested.requestIds.map(label).join(", ")
  }.`;

/** The rows a filter names, in words: "inconclusive observations". */
const subjectOf = (outcome: ObservationOutcomeFilter | ""): string =>
  outcome === ""
    ? "observations"
    : outcome === "triage_pending"
      ? "positives with triage pending"
      : `${outcome} observations`;

/**
 * The no-match sentence (O6), repeating the filters: "Nothing matches “refund” among
 * inconclusive observations in Session handling."
 */
export const noObservationMatch = (
  q: string,
  outcome: ObservationOutcomeFilter | "",
  goalTitle: string | undefined,
): string => {
  const words = q.trim();
  const where = goalTitle === undefined ? "" : ` in ${goalTitle}`;
  return words === ""
    ? `No ${subjectOf(outcome)}${where}.`
    : `Nothing matches “${words}” among ${subjectOf(outcome)}${where}.`;
};

/** The count beside the filters: "148 observations", or "5 of 148" when filtered. */
export const observationCount = (
  total: number,
  all: number,
  filtered: boolean,
): string =>
  filtered
    ? `${total.toLocaleString("en-GB")} of ${all.toLocaleString("en-GB")}`
    : `${all.toLocaleString("en-GB")} ${all === 1 ? "observation" : "observations"}`;

/** When it was recorded: "just now", "14m ago", "3h ago", or days. */
export const agoText = (at: number, now: number): string => {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${String(minutes)}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${String(hours)}h ago`;
  return `${String(Math.floor(hours / 24))}d ago`;
};

/** A test's time window: "14:02–14:03 today". */
export const windowText = (start: number, end: number, now: number): string => {
  const day = new Date(start).toDateString();
  const today = new Date(now).toDateString();
  return `${clockText(start)}–${clockText(end)}${day === today ? " today" : ` ${new Date(start).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`}`;
};

/**
 * Every actor of the cases, once each, in the order they first appear. One id may stand for
 * different actors in two cases (a role gained in between): each is listed.
 */
export const actorsOf = (
  cases: readonly { readonly actors: readonly ObservationActor[] }[],
): readonly ObservationActor[] => {
  const seen = new Map<string, ObservationActor>();
  for (const each of cases)
    for (const actor of each.actors) {
      const key = JSON.stringify([
        actor.id,
        actor.account,
        actor.role,
        actor.clientIdentity,
      ]);
      if (!seen.has(key)) seen.set(key, actor);
    }
  return [...seen.values()];
};

/** Every relationship of the cases, once each. */
export const relationshipsOf = (
  cases: readonly {
    readonly relationships: readonly ObservationRelationship[];
  }[],
): readonly ObservationRelationship[] => {
  const seen = new Map<string, ObservationRelationship>();
  for (const each of cases)
    for (const relation of each.relationships)
      seen.set(
        `${relation.subject} ${relation.relation} ${relation.object}`,
        relation,
      );
  return [...seen.values()];
};

/** A node this observation names, on the Surface graph of the goal it was recorded under. */
export const nodePlace = (
  targetId: string,
  goalId: string | null,
  node: string,
): Place => ({
  kind: "surface",
  targetId,
  ...(goalId === null ? {} : { goal: goalId }),
  node,
});

/** One of what was reached through a host, open on the Surface graph of the same goal. */
export const reachedPlace = (
  targetId: string,
  goalId: string | null,
  reached: string,
): Place => ({
  kind: "surface",
  targetId,
  ...(goalId === null ? {} : { goal: goalId }),
  reached,
});

/** The goal, the intent (on the observation) and the attempt's transcript it came from. */
export const recordPlaces = (
  targetId: string,
  record: TargetObservationDetail,
):
  | { readonly goal: Place; readonly intent: Place; readonly attempt: Place }
  | undefined => {
  const goalId = record.row.goalId;
  if (goalId === null) return undefined;
  return {
    goal: { kind: "goal", targetId, goalId, tab: "overview" },
    intent: {
      kind: "goal",
      targetId,
      goalId,
      tab: "intents",
      intent: record.intent.intentId,
      observation: record.row.observationId,
    },
    attempt: {
      kind: "attempt",
      targetId,
      attemptId: record.attempt.attemptId,
      goalId,
      intentId: record.intent.intentId,
    },
  };
};

/** An action's "GET /api/me". Some workers name the method in the endpoint too: once is enough. */
export const callText = (action: {
  readonly method: string;
  readonly endpoint: string;
}): string =>
  action.endpoint.startsWith(`${action.method} `)
    ? action.endpoint
    : `${action.method} ${action.endpoint}`;

/**
 * A Negative or Inconclusive whose worker was refused (round workerfb1): it is readable, and
 * it is no answer.
 */
export const WORKER_REFUSED = "Does not count: its worker was refused";
