/**
 * Why a result is inconclusive (findings loop F1).
 *
 * An inconclusive result used to carry only free text, so a reader could not tell "this
 * could not be tested as set up" from "this was tested, and the result is unclear". Every
 * inconclusive result now names one reason from a closed list, in addition to its free
 * text: an observation whose `outcome` is `inconclusive` (`record_observation`), and an
 * attempt whose worker ends it with the verdict `inconclusive` (`end_attempt`).
 *
 * **The pairing rule** ({@link inconclusiveReasonProblem}): a reason is required when the
 * result is inconclusive and must be absent otherwise. It is held where the result is
 * written — the store's two writes, which answer the tool with a refusal the worker can act
 * on — and not as a refinement of the input schemas: a schema refusal reaches a model as a
 * decode error that names a path, and these two need a sentence that says what to change.
 * The database's `CHECK` (migration `0031`) holds only the half that can be held for every
 * row: no reason on a result that is not inconclusive. An inconclusive result recorded
 * before the reason existed has none, and none is invented for it.
 *
 * Browser-safe: Effect Schema only.
 */
import { Schema } from "effect";

/**
 * The reasons, in the order every list of them is printed.
 *
 * A closed set: the difference between them is what a planner acts on (wait and retry,
 * provide an account, set the state up another way, fix the tooling, give it more time,
 * get better evidence for a claim the triager would not accept).
 */
export const InconclusiveReason = Schema.Literals([
  "rate_limited",
  "missing_account",
  "precondition_unreachable",
  "tooling_failure",
  "out_of_time",
  // The triager dismissed the attempt's positives three times (findings loop F4; counted
  // per attempt over overlapping cited requests, however worded, since Follow-ups M).
  "triage_dismissed",
  // An approved constraint forbids what the test needs (surface tree ST3b-2). On
  // `end_attempt` it travels with the constraint's id (`constraint_id`).
  "constraint_prohibited",
  // The app has no endpoint that names a session's signed-in account, so no session can be
  // tied to its account (Follow-ups M; operator, 2026-12-15): the operator can answer with
  // a fact naming one. No login fallback.
  "no_identity_endpoint",
  "other",
]);
export type InconclusiveReason = typeof InconclusiveReason.Type;

/** Every reason a worker may give, in order: what the tools and the briefs list. */
export const INCONCLUSIVE_REASONS: readonly InconclusiveReason[] =
  InconclusiveReason.literals;

/** What each reason means, as the tools' descriptions and refusals say it. */
export const INCONCLUSIVE_REASON_MEANINGS: Readonly<
  Record<InconclusiveReason, string>
> = {
  rate_limited:
    "the target throttled or blocked the requests before the test could decide",
  missing_account:
    "the test needs an account, role or credential this attempt does not have",
  precondition_unreachable:
    "the state the test needs could not be set up or reached",
  tooling_failure:
    "a tool, proxy or the environment failed; nothing was learned about the target",
  out_of_time: "the attempt ended before the test could finish",
  triage_dismissed:
    "the triager dismissed the attempt's positives three times: the stored requests do not show them",
  constraint_prohibited: "an approved constraint forbids what the test needs",
  no_identity_endpoint:
    "the app has no endpoint that names a session's signed-in account, so no session the claim depends on could be tied to its account",
  other: "none of the above; the free text must say what",
};

/** What a screen calls each reason. */
export const INCONCLUSIVE_REASON_LABELS: Readonly<
  Record<InconclusiveReason, string>
> = {
  rate_limited: "Rate-limited",
  missing_account: "Missing account",
  precondition_unreachable: "Precondition unreachable",
  tooling_failure: "Tooling failure",
  out_of_time: "Out of time",
  triage_dismissed: "Triage dismissed",
  constraint_prohibited: "Constraint prohibited",
  no_identity_endpoint: "No identity endpoint",
  other: "Other",
};

/** A reason as a screen says it: "Rate-limited". */
export const inconclusiveReasonLabel = (reason: InconclusiveReason): string =>
  INCONCLUSIVE_REASON_LABELS[reason];

/**
 * One line per reason, `value — meaning`, for a tool description or a brief: the same
 * words wherever a worker is told what the reasons are.
 */
export const inconclusiveReasonLines = (indent = "  "): readonly string[] =>
  INCONCLUSIVE_REASONS.map(
    (reason) => `${indent}${reason} — ${INCONCLUSIVE_REASON_MEANINGS[reason]}`,
  );

/** Every reason with its meaning in one sentence part, for a refusal: `a (…), b (…)`. */
export const inconclusiveReasonChoices = (): string =>
  INCONCLUSIVE_REASONS.map(
    (reason) => `${reason} (${INCONCLUSIVE_REASON_MEANINGS[reason]})`,
  ).join(", ");

/**
 * A result word followed by its reason, as a briefing line says it: `inconclusive
 * (rate-limited)`. The word alone when there is no reason — a result that is not
 * inconclusive, or an inconclusive one recorded before reasons existed — so such a line
 * reads exactly as it did.
 */
export const withInconclusiveReason = (
  word: string,
  reason: InconclusiveReason | null | undefined,
): string =>
  reason === null || reason === undefined
    ? word
    : `${word} (${INCONCLUSIVE_REASON_LABELS[reason].toLowerCase()})`;

/**
 * What is wrong with a result's reason, or `undefined` when the pair is right.
 *
 * - `missing` — the result is inconclusive and names no reason.
 * - `misplaced` — a reason was given with a result that is not inconclusive (positive,
 *   negative, or an attempt's end without a verdict).
 *
 * One function for both tools, so `record_observation` and `end_attempt` cannot come to
 * disagree about the rule.
 */
export const inconclusiveReasonProblem = (
  result: string | null | undefined,
  reason: InconclusiveReason | null | undefined,
): "missing" | "misplaced" | undefined => {
  const given = reason !== null && reason !== undefined;
  if (result === "inconclusive") return given ? undefined : "missing";
  return given ? "misplaced" : undefined;
};

/** The `inconclusive_reason` parameter's own description, on both tools. */
export const INCONCLUSIVE_REASON_PARAMETER =
  "Why the result is inconclusive. Required when it is inconclusive, and left out otherwise. One of: " +
  INCONCLUSIVE_REASONS.join(", ") +
  ".";

/** What {@link intentInconclusiveReason} reads of one attempt of an intent. */
export interface AttemptEndForReason {
  /** The chain run it belongs to, or null outside a chain. */
  readonly chainRun: number | null;
  /** When its worker ended it with `end_attempt`, or null when it did not. */
  readonly endAt: number | null;
  readonly verdict: string | null;
  readonly inconclusiveReason: InconclusiveReason | null;
}

/**
 * Why a Completed · Inconclusive intent is inconclusive: the reason its worker gave when it
 * ended its attempt Inconclusive — the newest such end among the attempts of the intent's
 * latest chain run.
 *
 * `undefined` for any other status, and when no attempt of that run ended Inconclusive
 * with a reason: its outcome then came from its observations, or from an end made before
 * reasons existed, and nothing is invented. Only the latest run is read, so an intent that
 * was reopened and came out inconclusive again does not show the earlier run's reason.
 *
 * One function for every reader — the briefing, the "what changed" block, the browser's
 * views — so they cannot disagree about which reason an intent shows.
 */
export const intentInconclusiveReason = (
  status: string,
  attempts: readonly AttemptEndForReason[],
): InconclusiveReason | undefined => {
  if (status !== "completed_inconclusive") return undefined;
  const runOf = (attempt: AttemptEndForReason): number =>
    attempt.chainRun ?? -1;
  let latestRun = -1;
  for (const attempt of attempts)
    latestRun = Math.max(latestRun, runOf(attempt));
  let newest:
    { readonly at: number; readonly reason: InconclusiveReason } | undefined;
  for (const attempt of attempts) {
    if (runOf(attempt) !== latestRun) continue;
    if (attempt.verdict !== "inconclusive") continue;
    if (attempt.endAt === null || attempt.inconclusiveReason === null) continue;
    if (newest === undefined || attempt.endAt >= newest.at)
      newest = { at: attempt.endAt, reason: attempt.inconclusiveReason };
  }
  return newest?.reason;
};

/**
 * A reason read off an event payload or any other untyped value, in a sentence's words —
 * `rate-limited`, `missing account` — or `undefined` when the value is not one of the
 * reasons. For the readers that render a recorded event rather than a typed row.
 */
export const inconclusiveReasonWords = (value: unknown): string | undefined =>
  Schema.is(InconclusiveReason)(value)
    ? INCONCLUSIVE_REASON_LABELS[value].toLowerCase()
    : undefined;
