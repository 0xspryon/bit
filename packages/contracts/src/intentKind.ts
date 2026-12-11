/**
 * Intent kinds, a finding intent's markers, and the result an attempt gives beside its
 * verdict (findings loop F5).
 *
 * Until F5 every intent was the same thing: a question, worked by a chain of workers,
 * answered by observations. An intent now has a **kind**, fixed when it is created, and the
 * kind decides what "done" produces:
 *
 * | Kind | Made by | Its result |
 * | --- | --- | --- |
 * | `exploration` | planner (`create_exploration_intent`), operator | none — observations are the answer |
 * | `finding` | planner (`create_finding_intent`) | confirmed (an accepted report, F6b) / not confirmed (markers absent / inconclusive) |
 * | `fact_check` | planner (`create_fact_check_intent`) | confirmed / not confirmed |
 * | `verification` | operator only (F7) | reproduced / not reproduced / inconclusive |
 *
 * Two rules the rest of this file exists for:
 *
 * - **An observation is always knowledge and never a result.** A worker on any kind records
 *   them as before. The result is separate and travels in `end_attempt`, beside the
 *   verdict, in the one field its intent's kind names ({@link RESULT_FIELD}).
 * - ***Markers absent* counts only if the negative control showed the setup worked.** A
 *   finding intent declares its markers before any worker runs — what must be seen for the
 *   claim to hold (`present`), what is seen when it does not (`absent`), and the request
 *   that proves the test itself worked (`negative_control`). An "absent" from a setup that
 *   never worked says nothing about the claim, so it is refused and the worker is told the
 *   inconclusive reason that says what happened instead ({@link endResultProblem}).
 *
 * Every refusal a worker can be given about a result is written here, in one place, and
 * **none of them may read as "end now"**: each says what was wrong, that nothing was
 * recorded and the attempt is still running, and what to send when the testing is done.
 * A test holds every sentence this file can produce to that.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

import type { AttemptVerdict } from "./attemptEnd";
import {
  INCONCLUSIVE_REASON_LABELS,
  InconclusiveReason,
} from "./inconclusiveReason";

/** What an intent is for. Fixed at creation; nothing changes it afterwards. */
export const IntentKind = Schema.Literals([
  "exploration",
  "finding",
  "fact_check",
  "verification",
]);
export type IntentKind = typeof IntentKind.Type;

/** The kinds, as the page and the brief word them. Exploration is the quiet default. */
export const INTENT_KIND_LABELS: Readonly<Record<IntentKind, string>> = {
  exploration: "Exploration",
  finding: "Finding",
  fact_check: "Fact check",
  verification: "Verification",
};

/** "a finding intent": the kind inside a sentence. */
export const intentKindPhrase = (kind: IntentKind): string =>
  ({
    exploration: "an exploration intent",
    finding: "a finding intent",
    fact_check: "a fact-check intent",
    verification: "a verification intent",
  })[kind];

/* ── Markers ─────────────────────────────────────────────────────────────────── */

/** What a marker declares: see this file's header. */
export const MarkerKind = Schema.Literals([
  "present",
  "absent",
  "negative_control",
]);
export type MarkerKind = typeof MarkerKind.Type;

export const MARKER_KIND_LABELS: Readonly<Record<MarkerKind, string>> = {
  present: "Present",
  absent: "Absent",
  negative_control: "Negative control",
};

const MARKER_LETTER: Readonly<Record<MarkerKind, string>> = {
  present: "P",
  absent: "A",
  negative_control: "N",
};

/**
 * One declared marker. `id` is how a worker names it in `marker_results`: the kind's letter
 * and its place among that kind's markers, from 1 — `P1`, `A1`, `N1`, `N2`. Derived from
 * the stored order ({@link withMarkerIds}), never stored itself.
 */
export const IntentMarker = Schema.Struct({
  id: Schema.String,
  kind: MarkerKind,
  text: Schema.String,
});
export type IntentMarker = typeof IntentMarker.Type;

/** Markers in their stored order, each given its id. */
export const withMarkerIds = (
  markers: readonly {
    readonly kind: MarkerKind;
    readonly text: string;
  }[],
): IntentMarker[] => {
  const seen: Record<MarkerKind, number> = {
    present: 0,
    absent: 0,
    negative_control: 0,
  };
  return markers.map((marker) => {
    seen[marker.kind] += 1;
    return {
      id: `${MARKER_LETTER[marker.kind]}${String(seen[marker.kind])}`,
      kind: marker.kind,
      text: marker.text,
    };
  });
};

/** The longest a marker's text may be: a sentence or two a worker can check a response against. */
export const MARKER_TEXT_MAX_CHARS = 600;

/** What a worker saw of one marker. */
export const MarkerResultValue = Schema.Literals([
  "observed",
  "not_observed",
  "not_checked",
]);
export type MarkerResultValue = typeof MarkerResultValue.Type;

/**
 * One marker's result, as a worker reports it in `end_attempt`'s `marker_results`.
 *
 * `observed` means the worker saw exactly what the marker declares: for a present marker
 * the claim's evidence, for an absent marker what is seen when the claim is false, for a
 * negative control that the control held — the setup worked.
 */
export const MarkerResult = Schema.Struct({
  marker: Schema.String,
  result: MarkerResultValue,
  /** What was seen, in a line, naming the request it was seen in. */
  note: Schema.optional(Schema.NullOr(Schema.String)),
});
export type MarkerResult = typeof MarkerResult.Type;

/** How a marker's result reads on the page, by the marker's kind. */
export const markerResultLabel = (
  kind: MarkerKind,
  result: MarkerResultValue,
): string => {
  if (result === "not_checked") return "Not checked";
  if (kind === "negative_control")
    return result === "observed" ? "Held" : "Did not hold";
  if (kind === "present") return result === "observed" ? "Seen" : "Not seen";
  return result === "observed" ? "Seen" : "Not seen";
};

/** The markers as the lines a worker or a planner reads: `P1 (present): …`. */
export const markerLines = (markers: readonly IntentMarker[]): string[] =>
  markers.map(
    (marker) =>
      `${marker.id} (${MARKER_KIND_LABELS[marker.kind].toLowerCase()}): ${marker.text}`,
  );

/* ── Results ─────────────────────────────────────────────────────────────────── */

/**
 * A finding intent's result. `confirmed` goes with a Positive end, and bit takes it only
 * from an attempt whose report a reviewer accepted (findings loop F6b): a confirmed finding
 * **is** an accepted report, so nothing else — not a positive observation, not the worker's
 * word — confirms a finding intent. A Positive end that leaves the field out is read as
 * `confirmed` ({@link endResultOf}); the report rule holds either way.
 */
export const FindingResult = Schema.Literals([
  "confirmed",
  "markers_absent",
  "inconclusive",
]);
export type FindingResult = typeof FindingResult.Type;

export const FactCheckResult = Schema.Literals(["confirmed", "not_confirmed"]);
export type FactCheckResult = typeof FactCheckResult.Type;

export const VerificationResult = Schema.Literals([
  "reproduced",
  "not_reproduced",
  "inconclusive",
]);
export type VerificationResult = typeof VerificationResult.Type;

/** Any kind's result, as an attempt's row stores it. */
export const AttemptResult = Schema.Literals([
  "markers_absent",
  "inconclusive",
  "confirmed",
  "not_confirmed",
  "reproduced",
  "not_reproduced",
]);
export type AttemptResult = typeof AttemptResult.Type;

/** The three result fields of `end_attempt`, as the worker spells them. */
export type ResultField =
  "finding_result" | "fact_check_result" | "verification_result";

/** The one result field each kind takes; none for exploration. */
export const RESULT_FIELD: Readonly<Record<IntentKind, ResultField | null>> = {
  exploration: null,
  finding: "finding_result",
  fact_check: "fact_check_result",
  verification: "verification_result",
};

/**
 * The result that makes an intent of each kind Positive, for the three kinds whose Positive
 * **is** a result: a fact check `confirmed`, a verification `reproduced`, and a finding
 * intent `confirmed` — which bit takes only over an accepted report (findings loop F6b).
 * Null for exploration, which its observations answer.
 *
 * For a kind named here, **nothing but an end carrying this result counts as Positive**
 * (F5 review 1, F1): not a positive observation its worker recorded on the way, and not an
 * attempt that never gave a verdict. An observation is knowledge; "confirmed" is a claim
 * about the whole statement, and only the worker's end makes it — over a result claim
 * nobody dismissed.
 */
export const POSITIVE_RESULT: Readonly<
  Record<IntentKind, AttemptResult | null>
> = {
  exploration: null,
  finding: "confirmed",
  fact_check: "confirmed",
  verification: "reproduced",
};

/** Whether an intent of this kind is settled only by the result its worker ends with. */
export const settledByResultOnly = (kind: IntentKind): boolean =>
  POSITIVE_RESULT[kind] !== null;

/** Which verdict each result value goes with. */
const RESULT_VERDICTS: Readonly<
  Record<ResultField, Readonly<Record<string, readonly AttemptVerdict[]>>>
> = {
  finding_result: {
    confirmed: ["positive"],
    markers_absent: ["negative"],
    inconclusive: ["inconclusive"],
  },
  fact_check_result: {
    confirmed: ["positive"],
    // "Not confirmed" covers a check that ruled the fact out and one that could not decide.
    not_confirmed: ["negative", "inconclusive"],
  },
  verification_result: {
    reproduced: ["positive"],
    not_reproduced: ["negative"],
    inconclusive: ["inconclusive"],
  },
};

/** "'confirmed' with verdict 'positive', or …": the pairs a field accepts, in words. */
export const resultPairs = (field: ResultField): string =>
  Object.entries(RESULT_VERDICTS[field])
    .map(
      ([value, verdicts]) =>
        `'${value}' with verdict ${verdicts.map((verdict) => `'${verdict}'`).join(" or ")}`,
    )
    .join(", ");

/**
 * How `end_attempt`'s result fields are described to a worker: in the tool's description,
 * so every worker has it whatever its intent's kind; its own task names the one that is its.
 */
export const END_ATTEMPT_RESULT_LINES: readonly string[] = [
  "THE RESULT, beside the verdict. Your task says which kind of intent you work. An",
  "exploration intent takes no result: its observations are the answer. Any other kind",
  "takes exactly one result field, the one named for its kind, and it must agree with the",
  "verdict:",
  `  finding_result      — ${resultPairs("finding_result")}. A positive end is`,
  "                        taken only once a report of your intent was accepted",
  "                        (submit_report, then await_report_verdict) — yours, or the",
  "                        one bit told you was accepted; it may leave",
  "                        finding_result out. Give marker_results with a negative one.",
  `  fact_check_result   — ${resultPairs("fact_check_result")}.`,
  `  verification_result — ${resultPairs("verification_result")}.`,
  "A result field your intent's kind does not take is refused, naming the right one, and",
  "your attempt carries on.",
  "",
  "marker_results goes with finding_result: one entry per marker your task declares, as",
  '{ "marker": "P1", "result": "observed" | "not_observed" | "not_checked", "note": "<what',
  'you saw, naming the request>" }. observed means you saw exactly what the marker says —',
  "for a negative control, that the control held. 'markers_absent' is accepted only when",
  "every negative control is observed (your setup worked), every absent marker is",
  "observed, and no present marker is: an absent result from a setup that did not work",
  "says nothing, and is refused with the inconclusive reason to use instead. It also",
  "needs an observation of this attempt that cites a stored request in requests: record",
  "what you saw of the markers and the control as a negative observation first.",
  "",
  "A 'confirmed' fact check and a 'reproduced' verification are checked by a triager",
  "against the requests your positive observations of this attempt cite, before this call",
  "returns: wait for it. If it dismisses the result, the call is refused with its reason",
  "and your attempt carries on. What you check is fixed — a fact check's statement, what a",
  "verification reproduces — and your reason cannot narrow it: shown only in part, it is",
  "'not_confirmed' / 'not_reproduced'. To have it checked again, record new requests that",
  "show the whole of it and call again under a new operation_id: it is then checked over",
  "every request you cite. Sent again over the same requests alone, it is refused without",
  "a check. If it could not check, your attempt ends and the result waits for the",
  "operator.",
];

const STILL_RUNNING = "Nothing was recorded and your attempt is still running.";

/** The parameter descriptions of the three fields, one line each. */
export const RESULT_FIELD_PARAMETERS: Readonly<Record<ResultField, string>> = {
  finding_result: `Only on a finding intent: ${resultPairs("finding_result")}. Leave it out on any other kind. A positive end needs an accepted report of this attempt, and may leave it out.`,
  fact_check_result: `Only on a fact-check intent: ${resultPairs("fact_check_result")}. Leave it out on any other kind.`,
  verification_result: `Only on a verification intent: ${resultPairs("verification_result")}. Leave it out on any other kind.`,
};

/** What `end_attempt` is given about a result, for {@link endResultProblem}. */
export interface EndResultInput {
  readonly intentId: string;
  readonly kind: IntentKind;
  /** Null for a wind-down's end without a verdict. */
  readonly verdict: AttemptVerdict | null;
  readonly findingResult?: FindingResult | null | undefined;
  readonly factCheckResult?: FactCheckResult | null | undefined;
  readonly verificationResult?: VerificationResult | null | undefined;
  readonly markerResults?: readonly MarkerResult[] | null | undefined;
  /** The intent's declared markers, with their ids. Empty for any kind but finding. */
  readonly markers: readonly IntentMarker[];
}

const given = <A>(value: A | null | undefined): value is A =>
  value !== null && value !== undefined;

/** The result fields a call filled in, by their wire names. */
const givenFields = (input: EndResultInput): ResultField[] => [
  ...(given(input.findingResult) ? (["finding_result"] as const) : []),
  ...(given(input.factCheckResult) ? (["fact_check_result"] as const) : []),
  ...(given(input.verificationResult)
    ? (["verification_result"] as const)
    : []),
];

/** The value a call gave in one field. */
const valueOf = (
  input: EndResultInput,
  field: ResultField,
): string | undefined =>
  field === "finding_result"
    ? (input.findingResult ?? undefined)
    : field === "fact_check_result"
      ? (input.factCheckResult ?? undefined)
      : (input.verificationResult ?? undefined);

/**
 * The result an accepted end carries, for the attempt's row; null when it carries none. A
 * finding intent's Positive end is `confirmed` whether or not the field was given (F6b):
 * the accepted report bit requires for it is the confirmation.
 */
export const endResultOf = (input: EndResultInput): AttemptResult | null => {
  const field = RESULT_FIELD[input.kind];
  if (field === null) return null;
  const given = valueOf(input, field) as AttemptResult | undefined;
  if (
    given === undefined &&
    input.kind === "finding" &&
    input.verdict === "positive"
  )
    return "confirmed";
  return given ?? null;
};

/**
 * The exploration refusal, as agreed with the operator (plan.md, F5): the intent named, no
 * result taken, keep recording, and how to end when the testing is done.
 */
export const explorationResultRefusal = (intentId: string): string =>
  `Intent ${intentId} is an exploration intent and takes no result. Keep recording what you find with \`record_observation\`. When you have finished testing, call \`end_attempt\` with your verdict only.`;

const markerList = (markers: readonly IntentMarker[]): string =>
  markerLines(markers).join("; ");

const MARKER_ENTRY =
  '{ "marker": "P1", "result": "observed" | "not_observed" | "not_checked", "note": "<what you saw, naming the request>" }';

/**
 * Why a `markers_absent` result does not stand, or `undefined` when it does.
 *
 * In this order, because the first is the rule the kind exists for: every negative control
 * observed (the setup worked); every marker reported; no present marker observed; every
 * absent marker observed.
 */
const markersAbsentProblem = (input: EndResultInput): string | undefined => {
  const results = new Map(
    (input.markerResults ?? []).map((each) => [each.marker, each.result]),
  );
  const of = (kind: MarkerKind) =>
    input.markers.filter((marker) => marker.kind === kind);
  const inconclusive =
    "verdict 'inconclusive' with finding_result 'inconclusive'";

  // 1. The negative control: reported before anything else is weighed.
  for (const control of of("negative_control")) {
    const result = results.get(control.id);
    if (result === "observed") continue;
    if (result === "not_observed")
      return `'markers_absent' counts only when the negative control showed your setup worked, and ${control.id} did not hold: you reported it not_observed. An absent result from a setup that did not work says nothing about the claim. ${STILL_RUNNING} Run the control again (${control.text}). If it holds, check the markers again and send marker_results with ${control.id} 'observed'. If you cannot make it hold, the test could not decide the claim: that is ${inconclusive} and inconclusive_reason 'precondition_unreachable'.`;
    return `'markers_absent' counts only when the negative control showed your setup worked, and ${control.id} ${result === undefined ? "has no result in marker_results" : "was not checked"}. Without it an absent result says nothing about the claim. ${STILL_RUNNING} Run the control (${control.text}). If it holds, send marker_results with ${control.id} 'observed'. If you cannot run it, the test could not decide the claim: that is ${inconclusive} and the inconclusive_reason that names what stopped you — 'rate_limited', 'missing_account', 'tooling_failure' or 'out_of_time'.`;
  }
  // 2. Every marker has a result.
  const missing = input.markers.filter((marker) => !results.has(marker.id));
  if (missing.length > 0)
    return `finding_result 'markers_absent' needs a result for every declared marker, and marker_results has none for ${missing.map((marker) => marker.id).join(", ")}. ${STILL_RUNNING} Check ${missing.length === 1 ? "it" : "each"} and send marker_results with one entry per marker, as ${MARKER_ENTRY}. The markers: ${markerList(input.markers)}.`;
  // 3. No present marker was seen.
  for (const marker of of("present")) {
    const result = results.get(marker.id);
    if (result === "observed")
      return `finding_result 'markers_absent' says no present marker was seen, and you reported ${marker.id} observed. ${STILL_RUNNING} A present marker you saw is the claim's own evidence: record it with record_observation as a positive, citing the request, and carry on. If ${marker.id} was reported by mistake, send marker_results with it 'not_observed'.`;
    if (result === "not_checked")
      return `finding_result 'markers_absent' needs every present marker checked and not seen, and ${marker.id} was not checked. ${STILL_RUNNING} Check it (${marker.text}). If you cannot, the test did not decide the claim: that is ${inconclusive} and the inconclusive_reason that names what stopped you.`;
  }
  // 4. Every absent marker was seen.
  for (const marker of of("absent")) {
    const result = results.get(marker.id);
    if (result !== "observed")
      return `finding_result 'markers_absent' needs each absent marker observed — what you see when the claim is false — and ${marker.id} is ${result ?? "not reported"}. ${STILL_RUNNING} Check it (${marker.text}). If the present markers are not there and this is not either, the test did not decide the claim: that is ${inconclusive} and the inconclusive_reason that fits ('other' when none does, saying what you saw).`;
  }
  return undefined;
};

/**
 * Why an `end_attempt`'s result is refused, as the sentence the worker reads, or
 * `undefined` when it is accepted.
 *
 * The rules, in the order they are told:
 *
 * 1. an exploration intent takes no result ({@link explorationResultRefusal});
 * 2. a field of another kind is refused, naming the right one;
 * 3. an end without a verdict (a wind-down) carries no result, and no marker results;
 * 4. the kind's own field is required — except on a finding intent's positive end, which
 *    may leave it out: its confirmation is the accepted report bit checks (F6b);
 * 5. the result and the verdict must agree;
 * 6. `marker_results` names only the intent's markers, each once;
 * 7. `markers_absent` stands only over a passing negative control
 *    ({@link markersAbsentProblem}).
 */
export const endResultProblem = (input: EndResultInput): string | undefined => {
  const fields = givenFields(input);
  const own = RESULT_FIELD[input.kind];
  const phrase = intentKindPhrase(input.kind);

  if (own === null)
    return fields.length > 0 || given(input.markerResults)
      ? explorationResultRefusal(input.intentId)
      : undefined;

  const others = fields.filter((field) => field !== own);
  if (others.length > 0)
    return `Intent ${input.intentId} is ${phrase}: its result goes in ${own} (${resultPairs(own)}), not ${others.join(" or ")}. ${STILL_RUNNING} When you have finished testing, call end_attempt with ${own} and without ${others.join(" and ")}.`;

  if (input.kind !== "finding" && given(input.markerResults))
    return `Intent ${input.intentId} is ${phrase} and declares no markers, so it takes no marker_results. ${STILL_RUNNING} When you have finished testing, call end_attempt with ${own} and without marker_results.`;

  const value = valueOf(input, own);

  if (input.verdict === null) {
    if (value !== undefined)
      return `An end without a verdict carries no result, and ${own} was given with no verdict. ${STILL_RUNNING} Give the verdict your evidence supports together with ${own}, or leave both out while your goal winds down.`;
    /*
     * Nor marker results (F5 review 1, L3). An end without a verdict is the one write the
     * read gate lets through, so a worker that had read nothing could store what it "saw"
     * of each marker, and the page showed it as the newest result per marker. What a
     * worker saw of the markers is part of a result: it goes with a verdict, or into the
     * handoff summary in words.
     */
    return (input.markerResults ?? []).length === 0
      ? undefined
      : `An end without a verdict carries no result, and marker_results was given with no verdict. ${STILL_RUNNING} Give the verdict your evidence supports together with ${own} and marker_results, or leave marker_results out while your goal winds down and say what you saw of each marker in handoff_summary.`;
  }

  if (value === undefined) {
    // A finding intent's positive: its confirmation is the accepted report the store
    // checks (F6b). Marker results may ride along; nothing else is asked.
    if (input.kind === "finding" && input.verdict === "positive")
      return markerIdProblem(input);
    return `Intent ${input.intentId} is ${phrase}, so its end needs ${own} beside the verdict: ${resultPairs(own)}. ${STILL_RUNNING} Carry on if your testing is not finished; when it is, call end_attempt with your verdict and ${own}${input.kind === "finding" ? " and marker_results" : ""}.`;
  }

  const verdicts = RESULT_VERDICTS[own][value] ?? [];
  if (!verdicts.includes(input.verdict))
    return `${own} '${value}' goes with verdict ${verdicts.map((verdict) => `'${verdict}'`).join(" or ")}, and this call's verdict is '${input.verdict}'. ${STILL_RUNNING} Decide which your evidence supports and send the two so they agree: ${resultPairs(own)}.`;

  if (input.kind !== "finding") return undefined;
  const ids = markerIdProblem(input);
  if (ids !== undefined) return ids;
  return value === "markers_absent" ? markersAbsentProblem(input) : undefined;
};

/** `marker_results` naming a marker the intent does not declare, or one twice. */
const markerIdProblem = (input: EndResultInput): string | undefined => {
  const known = new Set(input.markers.map((marker) => marker.id));
  const seen = new Set<string>();
  for (const each of input.markerResults ?? []) {
    if (!known.has(each.marker))
      return `marker_results names '${each.marker}', which is not a marker of intent ${input.intentId}. ${STILL_RUNNING} Its markers are: ${markerList(input.markers)}. Send one entry per marker, as ${MARKER_ENTRY}.`;
    if (seen.has(each.marker))
      return `marker_results lists ${each.marker} twice. ${STILL_RUNNING} Send one entry per marker, as ${MARKER_ENTRY}.`;
    seen.add(each.marker);
  }
  return undefined;
};

/**
 * What `end_attempt` says to *markers absent* from an attempt that has recorded **no
 * observation citing a stored request** (F5 review 1, L7).
 *
 * The negative-control rule reads what the worker reports, and a worker's word alone was
 * enough: `markers_absent` was accepted with no note, no cited request and no observation
 * recorded by any attempt. *Markers absent* over a control that held is a claim about what
 * the target answered, and a positive already has to cite the stored requests it rests on
 * (F4). So a negative result of a finding intent needs at least one observation of the
 * attempt that cites at least one — and without one the honest end is inconclusive, which
 * the sentence names. Which marker each request shows is the report's to say (F6), not
 * this rule's.
 */
export const MARKERS_ABSENT_UNCITED_REFUSAL = `finding_result 'markers_absent' is a claim about what the target answered, so it rests on stored proxy requests, and this attempt has recorded no observation that cites one. ${STILL_RUNNING} Record what you saw of the markers and the negative control with record_observation — outcome 'negative', listing in requests the stored requests that show it — then call end_attempt with finding_result 'markers_absent' again under a new operation_id. If there is no stored request to cite, the test did not decide the claim: that is verdict 'inconclusive' with finding_result 'inconclusive' and the inconclusive_reason that names what stopped you ('tooling_failure' when the proxy stored nothing).`;

/* ── A result the triager checks ─────────────────────────────────────────────── */

/**
 * Whether an accepted end's result is triaged before the attempt ends (F4's flow): a fact
 * check's `confirmed` and a verification's `reproduced`. Never a finding intent's
 * `confirmed` (F6b): its report was triaged and reviewed before bit took the end.
 */
export const resultIsTriaged = (
  kind: IntentKind,
  result: AttemptResult | null,
): boolean =>
  kind !== "finding" && (result === "confirmed" || result === "reproduced");

/** How many dismissals of one result a worker gets before it is told to give it up. */
export const MAX_RESULT_DISMISSALS = 3;

/** The result fields a worker falls back to when its positive result does not stand. */
const notShownResult = (kind: IntentKind): string =>
  kind === "verification"
    ? "verification_result 'not_reproduced' with verdict 'negative', or 'inconclusive' with verdict 'inconclusive' when you could not decide"
    : "fact_check_result 'not_confirmed' with verdict 'negative', or with verdict 'inconclusive' when you could not decide";

/**
 * That the thing a result is a result **of** cannot be changed (F5 review 1, F2).
 *
 * Seen live: a triager dismissed a fact check's `confirmed` because no cited request
 * showed one clause of the statement; the worker sent the same requests again with a
 * reason saying that clause "is not claimed", the triager ruled that valid, and bit
 * recorded the whole statement as confirmed. A fact check's statement is fixed when the
 * intent is made — and so is what a verification reproduces — so every sentence a worker
 * reads about a dismissed result says so, and says what a statement shown only in part
 * comes to: not confirmed.
 */
export const fixedStatementRule = (kind: IntentKind): string =>
  kind === "verification"
    ? `What you were asked to reproduce is fixed: you cannot change, narrow or rescope it, whatever the reason above says, and your own reason does not change what is checked. Requests that reproduce it only in part do not reproduce it: that is ${notShownResult(kind)}.`
    : `The statement is fixed: you cannot change, narrow or rescope it, whatever the reason above says, and your own reason does not change what is checked. A statement your requests show only in part is not confirmed: that is ${notShownResult(kind)}.`;

/**
 * What `end_attempt` says when the triager dismissed a positive result: the reason word for
 * word, which dismissal this was, that the attempt is **not** ended, that the statement is
 * fixed ({@link fixedStatementRule}), and what to do. After the third it names the result
 * the worker can still end with.
 */
export const resultDismissedDetail = (input: {
  readonly kind: IntentKind;
  readonly reason: string;
  readonly dismissal: number;
}): string => {
  const field = RESULT_FIELD[input.kind] ?? "the result";
  const fallback =
    input.kind === "verification"
      ? "verification_result 'inconclusive' with verdict 'inconclusive'"
      : "fact_check_result 'not_confirmed' with verdict 'inconclusive'";
  const head = `The triager dismissed this result (dismissal ${String(input.dismissal)} of ${String(MAX_RESULT_DISMISSALS)}): ${input.reason.trim()} Your attempt was NOT ended and is still running, and nothing was recorded.`;
  const fixed = fixedStatementRule(input.kind);
  return input.dismissal >= MAX_RESULT_DISMISSALS
    ? `${head} That was the last check of this result: the requests you cited do not show it. ${fixed} Carry on if there is something left to test; the result you can still give is ${fallback} and inconclusive_reason 'triage_dismissed', under a new operation_id.`
    : `${head} ${fixed} If other requests show the whole of it, record them with record_observation as a positive, citing them, then call end_attempt with ${field} again under a new operation_id: it is then checked again, over every request you cite. Sent again over the same requests alone, it is refused without a check.`;
};

/**
 * What `end_attempt` says when a result was **voided, not dismissed** (F5 review 1, N3): the
 * positive observation it rested on was dismissed while the result was being checked — by
 * the operator's Dismiss, or by a re-check — so the check came to nothing. It used to be
 * told as "The triager dismissed this result (dismissal 1 of 3)" and counted as one of the
 * worker's three: wrong about who decided, and about what was decided. `reason` is the
 * row's own sentence, which names who dismissed the observation and why.
 */
export const resultVoidedDetail = (input: {
  readonly kind: IntentKind;
  readonly reason: string;
}): string => {
  const field = RESULT_FIELD[input.kind] ?? "the result";
  return `${input.reason.trim()} That is not the triager's verdict on your result, and it counts as none of its ${String(MAX_RESULT_DISMISSALS)} dismissals. Your attempt was NOT ended and is still running, and nothing was recorded. If other requests show it, record them with record_observation as a positive, citing them, then call end_attempt with ${field} again under a new operation_id. Without a positive observation that stands, the result is ${notShownResult(input.kind)}.`;
};

/**
 * What `end_attempt` says to a positive result sent again over **only the requests an
 * earlier check of it already dismissed, in the same harness session** (F5 review 1, F2):
 * it is not checked again. A new reason does not change what the requests show — that was
 * the route by which a dismissed result was accepted after rewording. Starts no triage
 * and counts as no dismissal.
 *
 * It stops that literal re-send and nothing wider (F5 review 2, L1): what is compared is
 * request ids. One more cited request — new evidence, or the same request replayed — is
 * checked again over the whole set, and the chain's next worker is checked afresh. What
 * holds a narrowed claim out is the fixed statement the triager is given, not this.
 */
export const resultSameEvidenceRefusal = (kind: IntentKind): string => {
  const field = RESULT_FIELD[kind] ?? "the result";
  return `The triager already dismissed this result over the requests cited now, and you have recorded no new one since, so it is not checked again: another reason does not change what those requests show. ${STILL_RUNNING} ${fixedStatementRule(kind)} If other requests show the whole of it, record them with record_observation as a positive, citing them, then call end_attempt with ${field} again under a new operation_id.`;
};

/**
 * What `end_attempt` says to a call under a new operation id while an earlier call's result
 * is still with the triager (F5 review 1, L2): one result of an attempt is checked at a
 * time, and that call's answer is the one to wait for.
 */
export const resultCheckRunningRefusal = (operationId: string): string =>
  `The triager is still checking the result this attempt gave under operation ${operationId}, and one result is checked at a time. This call recorded nothing and started no second check; your attempt is still running. Wait for that call's answer. If it was cut off, send the same call again under operation_id ${operationId}: it is answered with what the check came to.`;

/** What `end_attempt` says to a result already dismissed three times in this attempt. */
export const resultStrikesRefusal = (kind: IntentKind): string =>
  `The triager has dismissed this result ${String(MAX_RESULT_DISMISSALS)} times in this attempt, so it is not checked again. ${STILL_RUNNING} The result you can still give is ${
    kind === "verification"
      ? "verification_result 'inconclusive' with verdict 'inconclusive'"
      : "fact_check_result 'not_confirmed' with verdict 'inconclusive'"
  } and inconclusive_reason 'triage_dismissed'.`;

/* ── How a settled intent reads, by kind ─────────────────────────────────────── */

/**
 * Where a non-exploration intent stands, in the words its kind uses: what the brief's line
 * and the page's status say. Derived (`intentResultOf`), never stored.
 *
 * - `open` — nothing has settled it: no worker yet, or its chain is running.
 * - `confirmed` — a finding intent whose report a reviewer accepted (F6b),
 *   a fact check confirmed, a verification reproduced.
 * - `not_confirmed` — a finding intent whose workers found the markers absent, a fact check
 *   that did not confirm, a verification that did not reproduce. `workers` is how many
 *   attempts of its last run reached that result: one "no" is weaker than three.
 * - `inconclusive` — its workers could not decide, with the typed reason.
 * - `triage_pending` — a positive of it, or its positive result, waits for a check.
 * - `withdrawn` — rejected by the operator or closed by the planner: it did not run out.
 */
export const IntentResultState = Schema.Literals([
  "open",
  "confirmed",
  "not_confirmed",
  "inconclusive",
  "triage_pending",
  "withdrawn",
]);
export type IntentResultState = typeof IntentResultState.Type;

/** A non-exploration intent's settled state, as views carry it. */
export const IntentResultView = Schema.Struct({
  state: IntentResultState,
  /** Attempts of its last run that reached the result; 0 when none did. */
  workers: Schema.Int,
  /** The observations a `confirmed` rests on: a finding intent's counted positives. */
  observationIds: Schema.Array(Schema.String),
  /** Why, for `inconclusive`. */
  inconclusiveReason: Schema.optionalKey(InconclusiveReason),
});
export type IntentResultView = typeof IntentResultView.Type;

const workersWord = (count: number): string =>
  `${String(count)} ${count === 1 ? "worker" : "workers"}`;

/**
 * The result as one phrase, by kind — the brief's line and the page's second line share it:
 * `not confirmed · markers absent · 2 workers`, `inconclusive · rate-limited`,
 * `confirmed`, `checked: not confirmed`, `not reproduced`, `open`, `triage pending`,
 * `withdrawn`.
 */
export const intentResultPhrase = (
  kind: IntentKind,
  result: IntentResultView,
): string => {
  const reason = (value: InconclusiveReason | undefined): string =>
    value === undefined
      ? ""
      : ` · ${INCONCLUSIVE_REASON_LABELS[value].toLowerCase()}`;
  switch (result.state) {
    case "open":
      return "open";
    case "triage_pending":
      return "triage pending";
    case "withdrawn":
      return "withdrawn";
    case "inconclusive":
      return `inconclusive${reason(result.inconclusiveReason)}${result.workers > 0 ? ` · ${workersWord(result.workers)}` : ""}`;
    case "confirmed":
      return kind === "verification" ? "reproduced" : "confirmed";
    case "not_confirmed":
      if (kind === "finding")
        return `not confirmed · markers absent · ${workersWord(result.workers)}`;
      if (kind === "verification")
        return `not reproduced · ${workersWord(result.workers)}`;
      return `checked: not confirmed · ${workersWord(result.workers)}`;
  }
};
