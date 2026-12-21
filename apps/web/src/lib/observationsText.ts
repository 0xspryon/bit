/**
 * The Observations page's words (A17, round obev), pure so a test reads them without a DOM:
 * the outcome filter's options, a row's triage line in bit's words, the contested warning,
 * and the no-match sentence that repeats the filters.
 */
import type {
  ObservationOutcomeFilter,
  ObservationTriageState,
} from "@bit/contracts";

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
 * A valid positive's warning when its attempt's result was later dismissed over a request
 * it cites (review 2): "Contested: you dismissed the result over #344."
 */
export const contestedLine = (
  contested: NonNullable<ObservationTriageState["contested"]>,
): string =>
  `Contested: ${contested.decidedBy === "operator" ? "you" : "the triager"} dismissed the result over ${
    contested.requestIds.length === 0
      ? "a request it cites"
      : contested.requestIds.map(requestLabel).join(", ")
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
