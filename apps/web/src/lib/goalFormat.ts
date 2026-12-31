/**
 * How a goal is worded on screen. Pure, so the wording is one place and testable alone.
 *
 * Shared by the goals list and the single-goal page because the two have to agree about
 * what a goal is *called*: a list row that read one way and the page it opens that read
 * another would be two names for one record.
 */
import { dayText, fullDateText } from "./dates";
import type {
  AttemptRunStatus,
  GoalStatus,
  GoalView,
  HarnessInstanceView,
  IntentAttemptView,
  IntentStatus,
  IntentView,
  NeedsYouKind,
  PlanRoundView,
  RoundDisposition,
  RoundStatus,
  TargetView,
} from "@bit/contracts";

import {
  goalIsOpen,
  INTENT_KIND_LABELS,
  inconclusiveReasonLabel,
  intentResultPhrase,
  isDeclinedProposal,
  isIntentCompleted,
  isRefused,
  isSideQuest,
} from "@bit/contracts";
import type { AttemptResult, IntentKind } from "@bit/contracts";
import type { InconclusiveReason } from "@bit/contracts";
import { DECIDING_AGENT_WORDS, GOAL_RULED_OUT_WORDS } from "@bit/contracts";
import { pillText, resolvePill } from "./modelPill";

/**
 * Why a result is inconclusive, as a screen says it beside "Inconclusive" (findings loop
 * F1): "Rate-limited", "Missing account", … — or `undefined` when it names no reason, which
 * every result that is not inconclusive does, and every inconclusive one recorded before
 * reasons existed. Such a row is drawn exactly as it was.
 */
export const reasonLabel = (
  reason: InconclusiveReason | null | undefined,
): string | undefined =>
  reason === null || reason === undefined
    ? undefined
    : inconclusiveReasonLabel(reason);

/** A word followed by its reason, when it has one: "Inconclusive · Rate-limited". */
export const withReason = (
  word: string,
  reason: InconclusiveReason | null | undefined,
): string => {
  const label = reasonLabel(reason);
  return label === undefined ? word : `${word} · ${label}`;
};

/** The reason an attempt's own Inconclusive verdict named, or `undefined`. */
const attemptReason = (
  attempt: IntentView["attemptList"][number],
): InconclusiveReason | undefined =>
  attempt.end?.verdict === "inconclusive"
    ? attempt.end.inconclusiveReason
    : undefined;

/**
 * What a goal is called: its title, which is the goal itself (A8). A goal has no separate
 * name, so there is nothing to fall back from.
 */
export const goalTitle = (goal: Pick<GoalView, "title">) => goal.title;

/**
 * A goal's title cut short for a crumb: its first sentence, then an ellipsis past `max`
 * characters. The full title is always on the page and in the crumb's own title.
 */
export const shortGoalTitle = (title: string, max = 60): string => {
  const first = /^(.+?[.!?])(\s|$)/.exec(title.trim())?.[1] ?? title.trim();
  return first.length <= max ? first : `${first.slice(0, max - 1).trimEnd()}…`;
};

/**
 * The Goals list's order (A8 G1, G3): pinned goals in a band on top, then everything else.
 * Within each band, goals that need the operator come first (round intentgroups), then those
 * still in progress (running, paused), then finished ones (completed met, completed not met,
 * ended), dimmed; within each of those, most recently updated first. Archived goals will form the bands' tails once Archive exists.
 */
export const goalListOrder = (
  a: Pick<GoalView, "pinned" | "attention" | "status" | "updatedAt" | "goalId">,
  b: Pick<GoalView, "pinned" | "attention" | "status" | "updatedAt" | "goalId">,
): number => {
  const finished = (status: GoalStatus) =>
    status === "running" || status === "paused" ? 0 : 1;
  return (
    Number(b.pinned) - Number(a.pinned) ||
    Number(b.attention.needed) - Number(a.attention.needed) ||
    finished(a.status) - finished(b.status) ||
    b.updatedAt - a.updatedAt ||
    a.goalId.localeCompare(b.goalId)
  );
};

/** The words for a status, as A8 sets them. */
export const statusLabel = (status: GoalStatus): string => {
  switch (status) {
    case "running":
      return "Running";
    case "paused":
      return "Paused";
    case "completed_met":
      return "Completed · Met";
    case "completed_not_met":
      return "Completed · Not met";
    case "ended":
      return "Ended by operator";
  }
};

/**
 * A goal's status as its row and chip say it (round goaldef): a goal its planner ruled out
 * reads "Not met · ruled out", which is a different ending from the rounds that found
 * nothing new. Every other goal reads {@link statusLabel}.
 */
export const goalStatusLabel = (
  goal: Pick<GoalView, "status" | "endBasis">,
): string =>
  goal.status === "completed_not_met" && goal.endBasis?.kind === "ruled_out"
    ? GOAL_RULED_OUT_WORDS
    : statusLabel(goal.status);

/**
 * A goal's definition beside its title (round goaldef; UAT items 5 and 7), one entry per
 * line: whether it ends on a finding, then each ending criterion that is set. An empty
 * criterion is left out, everywhere the goal is shown.
 */
export const goalDefinitionRows = (
  goal: Pick<
    GoalView,
    "endsOnFinding" | "positiveCriterion" | "negativeCriterion"
  >,
): readonly { readonly label: string; readonly text: string }[] => [
  {
    label: "Ends on a finding",
    text: goal.endsOnFinding
      ? "Yes: its planner closes it met only on an accepted finding."
      : "No: a knowledge goal, which can be met with no finding.",
  },
  ...((goal.positiveCriterion ?? "") === ""
    ? []
    : [
        {
          label: "End as a confident positive when",
          text: goal.positiveCriterion ?? "",
        },
      ]),
  ...((goal.negativeCriterion ?? "") === ""
    ? []
    : [
        {
          label: "End as a confident negative when",
          text: goal.negativeCriterion ?? "",
        },
      ]),
];

/** The same definition on one line, for a list row under the goal's title. */
export const goalDefinitionLine = (
  goal: Pick<
    GoalView,
    "endsOnFinding" | "positiveCriterion" | "negativeCriterion"
  >,
): string =>
  [
    goal.endsOnFinding ? "Ends on a finding" : "Knowledge goal",
    ...((goal.positiveCriterion ?? "") === ""
      ? []
      : [`Positive when: ${goal.positiveCriterion ?? ""}`]),
    ...((goal.negativeCriterion ?? "") === ""
      ? []
      : [`Negative when: ${goal.negativeCriterion ?? ""}`]),
  ].join(" · ");

/**
 * What a planner's close rests on, as the Overview's record says it under the reason
 * (round goaldef): the findings a Met names, "no finding" with why, or the negative
 * observations a ruled-out close cites; then the criterion it satisfied, when the goal had
 * one. Empty for a goal that has none recorded.
 */
export const endBasisLines = (
  goal: Pick<GoalView, "endBasis">,
): readonly string[] => {
  const basis = goal.endBasis;
  if (basis === undefined) return [];
  const observations =
    basis.observationIds.length === 0
      ? []
      : [`Observations cited: ${basis.observationIds.join(", ")}`];
  return [
    ...(basis.kind === "finding"
      ? [
          `Basis: ${plural(basis.findingIds.length, "finding", "findings")} (${basis.findingIds.join(", ")})`,
        ]
      : basis.kind === "no_finding"
        ? [
            `Basis: no finding${(basis.noFindingReason ?? "") === "" ? "" : `. ${basis.noFindingReason ?? ""}`}`,
          ]
        : ["Basis: the negative observations it cites"]),
    ...observations,
    ...(basis.criterion === undefined
      ? []
      : [`Criterion satisfied: ${basis.criterion}`]),
  ];
};

const plural = (count: number, one: string, many: string) =>
  `${String(count)} ${count === 1 ? one : many}`;

/**
 * "2 intents · 5 observations": the facets that have something in them, and only those.
 *
 * A zero is dropped rather than shown, because "0 attempts · 0 observations" teaches the
 * operator nothing the timestamp beside it does not. An empty string when every facet is
 * zero, so a caller can leave the line out entirely.
 */
export const countsLine = (counts: GoalView["counts"]): string =>
  [
    [counts.intents, "intent", "intents"] as const,
    [counts.attempts, "attempt", "attempts"] as const,
    [counts.observations, "observation", "observations"] as const,
  ]
    .filter(([count]) => count > 0)
    .map(([count, one, many]) => plural(count, one, many))
    .join(" · ");

/**
 * The full date and time in the reader's own locale: what a date's hover says
 * (`dates.ts`'s {@link fullDateText}). A date shown on screen is `When.svelte`'s
 * "today 09:24" form (bug-forge C2 fix 1, build 3).
 */
export const whenText = (at: number): string => fullDateText(at);

/**
 * The words for an intent's status (goal-loop slice 5a, A9 H4).
 *
 * A completed outcome is "Completed · Positive / Inconclusive / Negative": derived from the
 * intent's observations, and each speaking only to its thesis under the conditions tested.
 * `claimed` reads "Claimed": its worker chain holds it.
 */
export const intentStatusLabel = (status: IntentStatus): string => {
  switch (status) {
    case "proposed":
      return "Proposed";
    case "open":
      return "Open";
    case "claimed":
      return "Claimed";
    case "completed_positive":
      return "Completed · Positive";
    case "completed_inconclusive":
      return "Completed · Inconclusive";
    case "completed_negative":
      return "Completed · Negative";
    case "closed_by_planner":
      return "Closed by planner";
    case "rejected":
      return "Rejected";
  }
};

/* ── Parked workers (findings loop F6c) ─────────────────────────────────────── */

/** A parked worker as the intent's view says it. */
export type ParkedView = NonNullable<IntentView["parked"]>;

/** bit's sentence for a wake that could not start, without its closing full stop. */
const wakeHeldDetail = (detail: string | undefined): string =>
  (detail ?? "its session could not be started").replace(/[.\s]+$/u, "");

/**
 * A parked worker in a chip's words, the same on its intent's row and its attempt: whose
 * turn it is with the report. Once the verdict is in, the report is with nobody — the wake
 * is what is waited for.
 */
export const parkedLabel = (parked: ParkedView): string =>
  parked.wakeDue
    ? "Parked · verdict in"
    : parked.with === "operator"
      ? "Parked · report with you"
      : "Parked · report with the reviewer";

/**
 * How a parked worker's run ended, as the start of a sentence that goes on "while its
 * report …" (F6c fix 1, n1; Follow-ups F, R2-n1). A worker killed or lost while it waited in
 * the report's hold did not end its turn to wait: its session ended without bit learning how
 * its last turn went (`uncertain`), it was cut off (`interrupted`), or its turn failed. Only
 * a run that ended by itself "ended its turn". The history's parked line draws the same
 * distinction (`intentViews.ts`, `intent.chain.parked`).
 */
const parkedEnd = (status: AttemptRunStatus | undefined): string =>
  status === "uncertain"
    ? "Its session ended without bit learning how its last turn went, while"
    : status === "interrupted"
      ? "It was cut off while"
      : status === "failed"
        ? "Its turn failed while"
        : "Its turn ended while";

/**
 * The transcript's closing line for a parked turn, before what came of it: the same
 * distinction as {@link parkedEnd}.
 */
export const parkedTurnWords = (
  status: AttemptRunStatus | undefined,
): string =>
  status === "uncertain"
    ? "This session ended without bit learning how its last turn went, while its report was checked, and bit parked the attempt."
    : status === "interrupted"
      ? "This turn was cut off while its report was checked, and bit parked the attempt."
      : status === "failed"
        ? "This turn failed while its report was checked, and bit parked the attempt."
        : "This turn ended to wait for its report's verdict, and bit parked the attempt.";

/**
 * What a parked worker waits for, as one sentence under its row: who has the report, and
 * what bit does next. A wake that is due says what **actually** holds it back (F6c fix 1,
 * L2): only a running goal wakes a worker; a wake takes a place under Run at most like any
 * start, and that is said only when no place is free; a wake that could not start says
 * bit's own reason; and one nothing holds is simply about to happen.
 */
export const parkedWords = (
  parked: ParkedView,
  goalStatus: GoalStatus | undefined,
  /** The parked attempt's own status: how its run ended ({@link parkedEnd}). */
  status: AttemptRunStatus | undefined,
): string => {
  const report = `report ${parked.reportId}`;
  if (parked.wakeDue) {
    const verdictIn = `The verdict on its ${report} is in.`;
    if (goalStatus === "paused")
      return `${verdictIn} bit wakes its session with it when you resume the goal.`;
    if (parked.wakeHeldBy?.reason === "no_place")
      return `${verdictIn} bit wakes its session with it as soon as a place under Run at most is free.`;
    if (parked.wakeHeldBy?.reason === "could_not_start")
      return `${verdictIn} bit could not wake its session with it yet: ${wakeHeldDetail(parked.wakeHeldBy.detail)}. bit tries again by itself.`;
    return `${verdictIn} bit wakes its session with it at its next check.`;
  }
  return parked.with === "operator"
    ? `${parkedEnd(status)} its ${report} was checked, and the check failed: the report waits for you. bit wakes its session when you Accept or Return it.`
    : `${parkedEnd(status)} its ${report} is checked. It takes no place under Run at most, and bit wakes its session with the verdict.`;
};

/**
 * What becomes of a parked worker's report when the operator stops the worker (F6c §8):
 * the review goes on, an acceptance still completes the intent, and any other verdict
 * waits for the next worker the operator starts.
 */
export const stopParkedWords = (parked: ParkedView): string =>
  parked.wakeDue
    ? `Its report ${parked.reportId} has its verdict, which the next worker you start on the intent is told with its first message.`
    : parked.with === "operator"
      ? `Its report ${parked.reportId} still waits for you: if you Accept it, the intent completes Positive; if you Return it, the next worker you start on the intent is told with its first message.`
      : `Its report ${parked.reportId} stays with the reviewer. If it is accepted, the intent still completes Positive. If it is returned or dismissed, the verdict waits on this page, and the next worker you start on the intent is told it with its first message.`;

/** The same, short, for the intent's row: what happens next. */
export const parkedRowWords = (
  parked: ParkedView,
  goalStatus: GoalStatus | undefined,
): string =>
  parked.wakeDue
    ? goalStatus === "paused"
      ? "its worker is woken when you resume the goal"
      : parked.wakeHeldBy?.reason === "no_place"
        ? "its worker is woken when a place is free"
        : parked.wakeHeldBy?.reason === "could_not_start"
          ? "its worker could not be woken yet; bit tries again"
          : "its worker is woken at the next check"
    : parked.with === "operator"
      ? "its worker is woken when you Accept or Return the report"
      : "its worker is woken with the verdict";

/**
 * The verdicts an attempt's first message carried (F6c §9), as one line: bit woke the
 * parked session with them, or — the session could not be reopened, or nobody was parked
 * — told a fresh worker in its place.
 */
export const verdictsToldWords = (
  told: NonNullable<IntentView["attemptList"][number]["verdictsTold"]>,
): string => {
  const list = told
    .map((each) => `${each.reportId} (${each.verdict})`)
    .join(", ");
  const noun =
    told.length === 1 ? "the verdict on report" : "the verdicts on reports";
  return told.some((each) => each.by === "wake")
    ? `bit woke this session with ${noun} ${list}.`
    : `bit told it ${noun} ${list} with its first message, in place of the worker that submitted ${told.length === 1 ? "it" : "them"}.`;
};

/**
 * Why Run and Resume are off on an intent whose worker is parked (F6c §8), as the server's
 * refusal says it: a second worker would work the same claim twice.
 */
export const PARKED_NO_START =
  "Its worker is parked on a report and still holds the intent. Stop the parked worker to hand the intent to another.";

/* ── Intent kinds (findings loop F5, A9b) ───────────────────────────────────── */

/** An intent's kind; exploration when its view says none. */
export const intentKindOf = (intent: Pick<IntentView, "kind">): IntentKind =>
  intent.kind ?? "exploration";

/**
 * The kind as the row's chip says it: one or two words, and nothing for an exploration
 * intent — the quiet default, which is most of every list.
 */
export const intentKindChip = (
  intent: Pick<IntentView, "kind">,
): string | undefined => {
  const kind = intentKindOf(intent);
  return kind === "exploration" ? undefined : INTENT_KIND_LABELS[kind];
};

/**
 * A completed intent's status in its kind's own words (A9b K4, K8, K9). A finding intent
 * that failed to confirm its claim is *Not confirmed* — never *Negative*, which is an
 * exploration answering its question. Any other status, and every exploration intent, keeps
 * {@link intentStatusLabel}.
 */
export const intentKindStatusLabel = (
  intent: Pick<IntentView, "status" | "kind" | "result"> & {
    readonly rejection?: IntentView["rejection"];
    readonly parked?: IntentView["parked"];
  },
): string => {
  // Its worker is parked on a report (findings loop F6c): claimed, and nothing of it runs.
  if (intent.status === "claimed" && intent.parked !== undefined)
    return parkedLabel(intent.parked);
  // A proposal the operator rejected is Declined (findings loop F8b; plan 2026-11-30 round 3).
  if (
    intent.rejection !== undefined &&
    isDeclinedProposal({ status: intent.status, rejection: intent.rejection })
  )
    return "Declined";
  const kind = intentKindOf(intent);
  if (
    kind === "exploration" ||
    intent.result === undefined ||
    !isIntentCompleted(intent.status)
  )
    return intentStatusLabel(intent.status);
  switch (intent.result.state) {
    case "confirmed":
      return kind === "verification"
        ? "Completed · Reproduced"
        : "Completed · Confirmed";
    case "not_confirmed":
      return kind === "verification"
        ? "Completed · Not reproduced"
        : "Completed · Not confirmed";
    case "inconclusive":
      return "Completed · Inconclusive";
    default:
      return intentStatusLabel(intent.status);
  }
};

/** Whether a completed intent's mark is the kinds' own ∅ (not confirmed) rather than −. */
export const intentNotConfirmed = (
  intent: Pick<IntentView, "status" | "kind" | "result">,
): boolean =>
  intentKindOf(intent) !== "exploration" &&
  isIntentCompleted(intent.status) &&
  intent.result?.state === "not_confirmed";

const workersWord = (count: number): string =>
  `${String(count)} ${count === 1 ? "worker" : "workers"}`;

/**
 * What a completed non-exploration intent says under its status (A9b K1, K4): how strong
 * the result is. `markers absent · 2 workers` for a finding intent that was not confirmed —
 * one worker's no is weaker than three — the typed reason for an inconclusive one, and the
 * worker count for a fact check or a verification. Nothing for any other intent.
 */
export const intentKindAside = (
  intent: Pick<IntentView, "status" | "kind" | "result">,
): string | undefined => {
  const kind = intentKindOf(intent);
  const result = intent.result;
  if (
    kind === "exploration" ||
    result === undefined ||
    !isIntentCompleted(intent.status)
  )
    return undefined;
  if (result.state === "not_confirmed")
    return kind === "finding"
      ? `markers absent · ${workersWord(result.workers)}`
      : workersWord(result.workers);
  if (result.state === "inconclusive") {
    const reason = reasonLabel(result.inconclusiveReason)?.toLowerCase();
    return reason === undefined
      ? result.workers > 0
        ? workersWord(result.workers)
        : undefined
      : `${reason}${result.workers > 0 ? ` · ${workersWord(result.workers)}` : ""}`;
  }
  return undefined;
};

/** The whole result as one phrase, as the planner's brief says it: for a tooltip. */
export const intentResultTitle = (
  intent: Pick<IntentView, "kind" | "result">,
): string | undefined =>
  intent.kind === undefined || intent.result === undefined
    ? undefined
    : intentResultPhrase(intent.kind, intent.result);

/**
 * An attempt's own result as its chip says it (A9b K4: "Attempt 1 · ∅ Not confirmed"): the
 * result its worker gave beside the verdict, in the kind's words. `undefined` for an attempt
 * that gave none — every attempt on an exploration intent.
 */
export const attemptResultLabel = (
  result: AttemptResult | undefined,
): string | undefined =>
  result === undefined
    ? undefined
    : {
        markers_absent: "Not confirmed",
        not_confirmed: "Not confirmed",
        not_reproduced: "Not reproduced",
        confirmed: "Confirmed",
        reproduced: "Reproduced",
        inconclusive: "Inconclusive",
      }[result];

/** The outcome glyph a completed status carries in the table (H4): + ? −. */
export const intentOutcomeGlyph = (status: IntentStatus): string =>
  status === "completed_positive"
    ? "+"
    : status === "completed_inconclusive"
      ? "?"
      : status === "completed_negative"
        ? "−"
        : "";

/**
 * A status as the filter's menu names it (A9 H4): the outcome alone, "Positive" rather than
 * "Completed · Positive", since the menu is a list of statuses and every outcome is one.
 */
export const intentFilterLabel = (status: IntentStatus): string =>
  status === "completed_positive"
    ? "Positive"
    : status === "completed_inconclusive"
      ? "Inconclusive"
      : status === "completed_negative"
        ? "Negative"
        : intentStatusLabel(status);

/**
 * An anchor as a row's second line names it (bug-forge C1): the observation's own number,
 * `obs_000003`, without the attempt it was recorded under (the id in full is the title).
 */
export const anchorShort = (observationId: string): string =>
  observationId.split("_att_")[0] ?? observationId;

/**
 * An untested dimension's address as a row names it (bug-forge C1): its observation's number
 * and the dimension's own key, `obs_000003#u2`.
 */
export const dimensionShort = (address: string): string => {
  const hash = address.indexOf("#");
  return hash < 0
    ? anchorShort(address)
    : `${anchorShort(address.slice(0, hash))}${address.slice(hash)}`;
};

/** What the status filter offers (H4), in its order. */
export const INTENT_STATUS_FILTER: readonly IntentStatus[] = [
  "proposed",
  "open",
  "claimed",
  "completed_positive",
  "completed_inconclusive",
  "completed_negative",
  "closed_by_planner",
  "rejected",
];

/**
 * One worker as its pill reads, in the words every other pill on this server uses (goal port
 * P5): the instance's name, the model's label and the level's — a `null` harness is the first
 * configured instance (D4), and an instance this server no longer configures is named
 * "(not configured)" (D3). `instance › model › thinking`, with " (full access)" where a worker
 * runs with it there (D5, slice 6b: every Pi worker, and a Claude Code one under bypass).
 */
export const pillWords = (
  pill: {
    readonly harness: string | null;
    readonly model: string | null;
    readonly thinking: string | null;
  },
  harnesses: readonly HarnessInstanceView[],
): string =>
  pillText(
    resolvePill(catalogueSpelling(pill, harnesses), harnesses, "worker"),
  );

/**
 * A pill whose model an attempt recorded as provenance — the bare model, without the
 * provider (`gpt-5.6-luna`) — spelled the way its instance's catalogue lists it, where the
 * catalogue lists exactly one model of that name under a provider (`openai/gpt-5.6-luna`,
 * Pi's spelling), so the pill can say its label. Anything else is left as it is.
 */
const catalogueSpelling = <
  P extends { readonly harness: string | null; readonly model: string | null },
>(
  pill: P,
  harnesses: readonly HarnessInstanceView[],
): P => {
  const model = pill.model;
  if (model === null || model.includes("/")) return pill;
  const models =
    harnesses.find((each) => each.instanceId === pill.harness)?.models ?? [];
  if (models.some((entry) => entry.id === model)) return pill;
  const spelled = models.filter((entry) => entry.id.endsWith(`/${model}`));
  return spelled.length === 1 && spelled[0] !== undefined
    ? { ...pill, model: spelled[0].id }
    : pill;
};

/** A model id without its provider prefix: `zai/glm-5` and `glm-5` are one model. */
const bareModel = (model: string | null): string | null =>
  model === null ? null : model.slice(model.indexOf("/") + 1);

/**
 * Whether what ran is what the chain planned (fix 2 nit): a field the plan left to the
 * default is not a difference, and a model is compared without its provider prefix.
 */
export const ranAsPlanned = (
  planned: {
    readonly harness: string | null;
    readonly model: string | null;
    readonly thinking: string | null;
  },
  actual: {
    readonly harness: string | null;
    readonly model: string | null;
    readonly thinking: string | null;
  },
): boolean =>
  (planned.harness === null || planned.harness === actual.harness) &&
  (planned.model === null ||
    bareModel(planned.model) === bareModel(actual.model)) &&
  (planned.thinking === null || planned.thinking === actual.thinking);

/**
 * Where a chain worker came from, as its line says it. The goal's default worker of an
 * intent that suggested an instance runs on that suggestion (goal port P6): its pill is the
 * suggestion's, and its line says so.
 */
export const workerFromText = (
  worker: IntentView["chain"][number],
  suggestion?: IntentView["suggestion"],
): string =>
  worker.from === "fallback"
    ? "the goal's fallback worker"
    : worker.from === "operator"
      ? "suggested by you"
      : worker.from === "default"
        ? suggestion?.instanceId != null
          ? "the goal's default worker, on this intent's suggestion"
          : "the goal's default worker"
        : `main agent · as stage ${String(worker.stage ?? "?")} ran`;

/**
 * An intent history line as a browser reads it: the `{pill}` it names said in the pill's
 * instance's and model's words, as every pill on these screens reads (goal port P6, Q2).
 */
export const historyText = (
  line: IntentView["history"][number],
  harnesses: readonly HarnessInstanceView[],
): string =>
  line.pill === undefined
    ? line.text
    : line.text.replace("{pill}", pillWords(line.pill, harnesses));

/**
 * An intent's own suggestion as a pill reads (goal port P6), or `null` when it made none:
 * the instance's name and the model's label, as every pill on this server says them.
 */
export const suggestionWords = (
  suggestion: IntentView["suggestion"],
  harnesses: readonly HarnessInstanceView[],
): string | null =>
  suggestion.instanceId === null && suggestion.model === null
    ? null
    : pillWords(
        {
          harness: suggestion.instanceId,
          model: suggestion.model,
          thinking: null,
        },
        harnesses,
      );

/**
 * Which row actions an intent's status allows (H4e): exactly these, so the menu never
 * offers what the server would refuse.
 */
export type IntentAction =
  | "approve"
  | "reject"
  | "suggest"
  | "run"
  | "resume"
  | "open_worker"
  | "stop"
  | "reopen";

/**
 * The attempt Resume in another worker… continues from, on an open intent: its latest
 * attempt, when the chain stopped there — stopped, uncertain, interrupted or failed, or
 * paused after (or during) its handoff summary. A start that never ran (fix 2, M-1) is
 * resumed from the attempt before it that did.
 */
export const resumableAttempt = (
  intent: IntentView,
): IntentView["attemptList"][number] | undefined => {
  if (intent.status !== "open") return undefined;
  const newest = [...intent.attemptList]
    .reverse()
    .filter((attempt) => attempt.status !== "running");
  const latest = newest[0];
  if (latest === undefined) return undefined;
  if (latest.startRefusal !== null)
    return newest.find((attempt) => attempt.startRefusal === null);
  return latest.stop !== null ||
    latest.status === "uncertain" ||
    latest.status === "interrupted" ||
    latest.status === "failed" ||
    latest.handoff?.state === "stored" ||
    latest.handoff?.state === "missing"
    ? latest
    : undefined;
};

/**
 * Which chain worker a resume runs by default (0-based): the one after the attempt's, or the
 * same one again when it was the last — or when its goal's wind-down stopped it (slice 6d):
 * a paused-stop keeps the intent's place in the chain, so its own worker carries on. The
 * goal's fallback worker is never the default while bit has not decided it is needed (round
 * workerfb1): it is there to pick.
 */
export const resumeWorkerIndex = (
  intent: IntentView,
  attempt: IntentView["attemptList"][number] | undefined,
): number => {
  // A verdict it gave while winding down (bug-forge C3) moved the chain on: not the same one.
  if (
    attempt?.windDown != null &&
    attempt.stop === null &&
    attempt.end?.verdict == null
  )
    return Math.min(
      Math.max(0, attempt.chainIndex ?? 0),
      Math.max(0, intent.chain.length - 1),
    );
  const next = (attempt?.chainIndex ?? -1) + 1;
  const last = ownWorkers(intent).length - 1;
  return next < intent.chain.length &&
    (next <= last || intent.chainNext === next)
    ? next
    : Math.max(0, Math.max(last, attempt?.chainIndex ?? 0));
};

/** The workers of an intent's chain that are not the goal's fallback. */
export const ownWorkers = (
  intent: Pick<IntentView, "chain">,
): IntentView["chain"] =>
  intent.chain.filter((worker) => worker.from !== "fallback");

export const intentActions = (
  status: IntentStatus,
  goalRunning: boolean,
  /** Whether the goal is running or paused: an ended goal's intents take no action. */
  goalOpen = goalRunning,
  /**
   * Whether the intent can be resumed (fix 3 nit): then Resume is its action, not Run this
   * intent — one of the two, never both. Run starts the chain over from its first worker,
   * and is the operator's to pick in the Resume dialog.
   */
  resumable = false,
): readonly IntentAction[] => {
  // An ended goal's proposal is still the operator's to close (findings loop F8b, as 0046
  // hands an ended goal's pending constraints to the operator): Decline only — nothing new
  // runs under an ended goal, so there is nothing to approve it into.
  if (!goalOpen) return status === "proposed" ? ["reject"] : [];
  switch (status) {
    case "proposed":
      return ["approve", "reject", "suggest"];
    case "open":
      return goalRunning
        ? [resumable ? "resume" : "run", "suggest", "reject"]
        : ["suggest", "reject"];
    case "claimed":
      return ["open_worker", "stop"];
    default:
      return ["reopen"];
  }
};

/** The menu's words for each action. */
export const intentActionLabel = (
  action: IntentAction,
  /** The worker a resume runs by default, 0-based. */
  resumeWorker = 0,
  /** The intent's status: a proposal is declined, not rejected (findings loop F8b). */
  status?: IntentStatus,
): string => {
  switch (action) {
    case "resume":
      return `Resume with Worker ${String(resumeWorker + 1)}…`;
    case "approve":
      return "Approve";
    case "reject":
      return status === "proposed" ? "Decline…" : "Reject…";
    case "suggest":
      return "Suggest a worker…";
    case "run":
      return "Run this intent";
    case "open_worker":
      return "Open worker";
    case "stop":
      return "Stop worker…";
    case "reopen":
      return "Reopen";
  }
};

/**
 * Why an agent winds down, as two or three words (slice 6d): the attempt card's reason. An
 * attempt is also wound down for its own compactions (findings loop PC): its session
 * compacted again after bit asked it to hand off.
 */
export const windDownReasonLabel = (
  why: "paused" | "ended" | "completed" | "compactions",
): string =>
  why === "paused"
    ? "Goal paused"
    : why === "ended"
      ? "Goal ended"
      : why === "completed"
        ? "Goal completed"
        : "Too many compactions";

/** What the goal is doing while its agents wind down: "Pausing", "Ending", "Completing". */
export const windDownVerb = (why: "paused" | "ended" | "completed"): string =>
  why === "paused" ? "Pausing" : why === "ended" ? "Ending" : "Completing";

/**
 * An attempt's compactions in one line for its page (findings loop PC): how many times its
 * harness compacted the session, and the two goal settings it was started under — whether
 * bit re-sends its state after each, and after how many it is asked to hand off. Once its
 * session took a request, the line says so. Nothing for an attempt started before the settings that never
 * compacted: there is nothing to say about it.
 */
export const attemptCompactionLine = (
  compaction: IntentView["attemptList"][number]["compaction"],
): string | undefined => {
  if (compaction === undefined) return undefined;
  if (
    compaction.count === 0 &&
    compaction.resendState === null &&
    compaction.handOffAfter === null
  )
    return undefined;
  return [
    `Compactions: ${String(compaction.count)}`,
    compaction.resendState === null
      ? undefined
      : `Re-send state: ${compaction.resendState ? "on" : "off"}`,
    compaction.handOffAfter === null
      ? undefined
      : `Hand off after: ${String(compaction.handOffAfter)}${
          compaction.handOffAskedAt === null ? "" : " (asked)"
        }`,
  ]
    .filter((part) => part !== undefined)
    .join(" · ");
};

/** Minutes and seconds left, "4:12"; "0:00" once the deadline has passed. */
export const clockLeft = (deadlineAt: number, now: number): string => {
  const seconds = Math.max(0, Math.ceil((deadlineAt - now) / 1000));
  return `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, "0")}`;
};

/**
 * A goal's wind-down in one line (slice 6d, A9 H1): "Pausing · 2 agents winding down · 4:12
 * left", or "Pausing · winding down" while the server has not counted them yet. A goal the
 * operator resumed inside the window says so (bug-forge B fix 1, L3): "Resumed · 2 agents
 * still winding down · 0:44 left" — what was asked still finishes or is force-stopped.
 */
export const windDownLine = (
  windDown: NonNullable<GoalView["windDown"]>,
  now: number,
  status?: GoalView["status"],
): string => {
  const resumed = status === "running";
  const verb = resumed ? "Resumed" : windDownVerb(windDown.why);
  const still = resumed ? "still winding down" : "winding down";
  return windDown.agents === 0
    ? `${verb} · ${still}`
    : `${verb} · ${plural(windDown.agents, "agent", "agents")} ${still} · ${clockLeft(windDown.deadlineAt, now)} left`;
};

/**
 * What an attempt's chip says when the positive it claimed was dismissed and none is left
 * (findings loop F4; F4 review 1, L4): its worker's Positive verdict, or the positive it
 * recorded, no longer stands. In the neutral colour, never the green of a Positive; the
 * dismissal and its reason are in the attempt's triage records below the row.
 */
export const POSITIVE_DISMISSED = "Positive dismissed";

/**
 * Whether an attempt's chip says {@link POSITIVE_DISMISSED} (F4 review 2, N1). Not when its
 * worker ended it Inconclusive or Negative itself: that verdict never rested on the
 * dismissed positive, so it stays on the chip, and the dismissal is in the triage records
 * under the row.
 */
const showsPositiveDismissed = (
  attempt: IntentView["attemptList"][number],
): boolean =>
  attempt.positiveDismissed === true &&
  attempt.end?.verdict !== "inconclusive" &&
  attempt.end?.verdict !== "negative";

/** Parked once, and no longer (findings loop F6c): woken, or its claim was released. */
const wasParked = (attempt: IntentView["attemptList"][number]): boolean =>
  attempt.parked === undefined && (attempt.parkedAt ?? null) !== null;

/**
 * A worker whose model refused (round workerfb1), unless its positive stands: what it
 * recorded counts for nothing, so no page shows its verdict as a result.
 */
export const refusedAttempt = (
  attempt: Pick<IntentAttemptView, "check" | "result">,
): boolean => isRefused(attempt.check) && attempt.result !== "positive";
/** Its chip: never "Stopped", which is what the operator's own Stop reads. */
const REFUSED = "Refused";

/** An attempt's own state as its chip says it (H4g). */
export const attemptStateLabel = (
  attempt: IntentView["attemptList"][number],
): string => {
  // Asked to wrap up by its goal's wind-down (slice 6d), and still at it.
  if (attempt.status === "running")
    return attempt.windDown == null ? "Running" : "Winding down";
  // A start whose row was written but that never ran (fix 2, M-1).
  if (attempt.startRefusal !== null) return "Could not start";
  // Parked on its report (findings loop F6c): waiting, not done.
  if (attempt.parked !== undefined) return parkedLabel(attempt.parked);
  // A planner round's stop (slice 6c, H4g): "Stopped by planner · <its two words>".
  if (attempt.stop !== null && attempt.stop.by === "planner")
    return attempt.stop.reason === null || attempt.stop.reason === ""
      ? "Stopped by planner"
      : `Stopped by planner · ${attempt.stop.reason}`;
  if (attempt.stop !== null) return "Stopped by you";
  if (refusedAttempt(attempt)) return REFUSED;
  // Nobody can say how it ended: that beats any reason it was given (bug-forge B fix 1, M1).
  if (attempt.status === "uncertain") return "Outcome unknown";
  // Its goal's wind-down (slice 6d): the two-word reason, the force-stop, or what cut it off.
  if (attempt.windDown != null) {
    const end = attempt.windDown.end ?? null;
    if (end === "server_stopped") return "Server stopped";
    if (end === "lost") return "Session lost";
    return attempt.windDown.forceStoppedAt !== null
      ? "Force-stopped"
      : windDownReasonLabel(attempt.windDown.why);
  }
  if (attempt.status === "failed") return "Failed";
  if (attempt.status === "interrupted") return "Interrupted";
  if (wasParked(attempt)) return "Waited for a verdict";
  // It claimed a positive that triage took away (F4 review 1, L4): never "Positive".
  if (showsPositiveDismissed(attempt)) return POSITIVE_DISMISSED;
  // The result it gave beside its verdict, in its intent's kind's words (F5).
  const result = attemptResultLabel(attempt.end?.result);
  if (result !== undefined) return result;
  if (attempt.result === "positive") return "Positive";
  // The reason an Inconclusive end named is on the attempt's own row, beside its chip
  // (findings loop F1): this one-phrase form sits in the Workers table's narrowest cell.
  if (attempt.result === "inconclusive") return "Inconclusive";
  if (attempt.result === "negative") return "Negative";
  return "No result recorded";
};

/** How long an attempt ran, or has run: "12 min", "1 h", "40 s". */
export const durationText = (from: number, to: number): string => {
  const seconds = Math.max(0, Math.round((to - from) / 1000));
  if (seconds < 60) return `${String(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)} min`;
  return `${String(Math.round(minutes / 60))} h`;
};

/**
 * What a completed non-exploration intent's status box says (A9b K4, K8): its result in its
 * kind's words, how strong it is, and what it does not mean. `undefined` for an exploration
 * intent and for one that is not completed.
 */
const kindOutcomeSentence = (intent: IntentView): string | undefined => {
  const kind = intentKindOf(intent);
  const result = intent.result;
  if (
    kind === "exploration" ||
    result === undefined ||
    !isIntentCompleted(intent.status)
  )
    return undefined;
  const head = intentKindStatusLabel(intent);
  const aside = intentKindAside(intent);
  const lead = aside === undefined ? head : `${head} · ${aside}`;
  if (kind === "finding") {
    // Its report, once accepted, is the finding.
    const found = intent.reports?.find((report) => report.findingId !== null);
    if (result.state === "confirmed")
      return `${lead} — a worker saw a present marker and ended Positive${result.observationIds.length === 0 ? "" : ` (${result.observationIds.join(", ")})`}. ${found === undefined ? "This is the claim confirmed, not yet a finding with a report." : `Its report was accepted as ${String(found.findingId)}.`}`;
    if (result.state === "not_confirmed")
      return `${lead} — ${result.workers === 1 ? "one worker" : `${String(result.workers)} workers`} checked the markers over a negative control that held and did not see the claim. ${result.workers === 1 ? "One worker's no is a weak no." : ""} That is not "safe": other conditions are untested.`.replace(
        "  ",
        " ",
      );
    return `${lead} — its workers could not decide the claim.`;
  }
  if (kind === "fact_check") {
    if (result.state === "confirmed")
      return `${lead} — a worker confirmed the statement and the triager checked it. It is told to no agent until it is saved as a fact and you approve it.`;
    return `${lead} — the statement was not confirmed. That does not refute it: it stands where it stood.`;
  }
  if (result.state === "confirmed")
    return `${lead} — a worker re-ran the claim and it reproduced.`;
  if (result.state === "not_confirmed")
    return `${lead} — a worker re-ran the claim and it did not reproduce. That is not "fixed": the session, the account or the route may have changed.`;
  return `${lead} — its worker could not tell whether the claim reproduces.`;
};

/**
 * What a completed intent's status box says (H4d): the outcome, then the conditions its
 * observations were tested under. Negative is never "not vulnerable".
 */
export const outcomeSentence = (intent: IntentView): string | null => {
  const kinded = kindOutcomeSentence(intent);
  if (kinded !== undefined) return kinded;
  const conditions = [
    ...new Set(
      intent.attemptList
        .map((attempt) => attempt.conditions)
        .filter((text) => text.trim() !== "")
        // The sentence ends the conditions with its own full stop (fix 1 nit: "notes.txt..").
        .map((text) => text.trim().replace(/[.\s]+$/, "")),
    ),
  ];
  const under =
    conditions.length === 0
      ? "under the conditions its attempts recorded"
      : `under the conditions tested: ${conditions.join("; ")}`;
  switch (intent.status) {
    case "completed_positive":
      return `Completed · Positive — at least one observation supports the thesis, ${under}.`;
    case "completed_inconclusive":
      // With why, when its worker's end named a reason (findings loop F1).
      return `Completed · ${withReason("Inconclusive", intent.inconclusiveReason)} — its workers ran out without a positive or a clear negative, ${under}.`;
    case "completed_negative":
      return `Completed · Negative — the thesis was not supported ${under}. That is not "safe": other conditions are untested.`;
    default:
      return null;
  }
};

/**
 * What an intent suggests running on, as a phrase, or `null` when it has no opinion.
 *
 * Advisory: the phrase is worded as a suggestion by its callers, never as where the intent
 * runs. What ran is the attempt's, and nothing here reads it.
 */
export const suggestionText = (
  suggestion: IntentView["suggestion"],
  /** What a model of an instance is called on screen (`modelNames.ts`); the id when absent. */
  name: (instanceId: string | null, model: string) => string = (_, model) =>
    model,
): string | null => {
  const parts = [
    suggestion.instanceId,
    suggestion.model === null
      ? null
      : name(suggestion.instanceId, suggestion.model),
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
};

/**
 * An intent's workers, in order, each as its pill reads — "Claude Code › Claude Opus 5 › High
 * (as stage 2 ran), then …" — in the words the rest of the app uses (goal port P3).
 */
export const workersText = (
  workers: IntentView["workers"],
  harnesses: readonly HarnessInstanceView[] = [],
): string =>
  workers
    .map((worker) => {
      const where = pillText(resolvePill(worker.pill, harnesses, "worker"));
      return worker.from === "fallback"
        ? `${where} (the fallback worker)`
        : worker.from === "default"
          ? `${where} (the default worker)`
          : worker.from === "operator"
            ? `${where} (suggested by you)`
            : `${where} (as stage ${String(worker.stage ?? "?")} ran)`;
    })
    .join(", then ");

/** "3 attempts", "1 attempt", "not run yet". */
export const attemptsText = (attempts: number): string =>
  attempts === 0 ? "not run yet" : plural(attempts, "attempt", "attempts");

/**
 * Why an intent cannot be run, or `null` when it can.
 *
 * One function for the list row and for the run box, so the two cannot disagree about
 * whether an intent is runnable. The goal's status is part of the answer — ending a goal
 * blocks new dispatch under it — and the sentence names it, so a disabled control is never
 * unexplained.
 */
export const notRunnableBecause = (
  intent: Pick<IntentView, "status" | "claimedByAttemptId"> & {
    /** Says a declined proposal from a rejected open intent (F8b); absent reads as rejected. */
    readonly rejection?: IntentView["rejection"];
    readonly parked?: IntentView["parked"];
  },
  goalStatus: GoalStatus | undefined,
): string | null => {
  if (intent.status === "claimed" && intent.parked !== undefined)
    return PARKED_NO_START;
  if (intent.status === "claimed") {
    return `Its workers are running it${
      intent.claimedByAttemptId === null
        ? "."
        : ` (attempt ${intent.claimedByAttemptId}).`
    }`;
  }
  if (
    intent.status === "completed_positive" ||
    intent.status === "completed_inconclusive" ||
    intent.status === "completed_negative"
  ) {
    return "It is completed; Reopen it to run it again.";
  }
  if (intent.status === "rejected" && intent.rejection?.by !== undefined)
    // Decided for the operator in YOLO mode (round yolo1).
    return `The ${DECIDING_AGENT_WORDS[intent.rejection.by.agent]} decided against it for you; Reopen it to run it.`;
  if (intent.status === "rejected")
    return isDeclinedProposal({
      status: intent.status,
      rejection: intent.rejection ?? null,
    })
      ? "You declined it; Reopen it to run it."
      : "You rejected it; Reopen it to run it.";
  if (intent.status === "closed_by_planner")
    return "The planner closed it, giving its reason; reopen it to run it.";
  if (intent.status === "proposed")
    return "It waits for your approval before it can run.";
  // Run is offered only on a running goal, so a goal that has never started — paused until
  // its first Start — never reaches here with its own sentence (bug-forge B, phase A review 2).
  if (goalStatus === "paused")
    return "This goal is paused, and nothing new runs under it until it is resumed.";
  if (goalStatus !== undefined && goalStatus !== "running") {
    return `This goal is ${statusLabel(goalStatus)}, and nothing new runs under a goal that has ended.`;
  }
  return null;
};

/**
 * The words for a round's execution status.
 *
 * It says how the *round* ended and never what the planning concluded — that is the
 * disposition, and the two are separate on purpose. `uncertain` is "Outcome unknown"
 * rather than "Failed": nobody could tell us how it ended, which is a weaker and truer
 * claim than failure, and a round has no word for failing.
 */
export const roundStatusLabel = (status: RoundStatus): string => {
  switch (status) {
    case "running":
      return "Running";
    case "settled":
      return "Finished";
    case "uncertain":
      return "Outcome unknown";
    case "interrupted":
      return "Stopped";
  }
};

/**
 * The words for what a round concluded.
 *
 * `objective_met` says it ended the goal, because that is the part an operator has to
 * know: it is the one disposition with a consequence beyond the round.
 */
export const dispositionLabel = (disposition: RoundDisposition): string => {
  switch (disposition) {
    case "actionable":
      return "Added work worth running";
    case "waiting":
      return "Waiting on work already out";
    case "no_useful_next_action":
      return "Out of ideas: nothing worth doing here";
    case "objective_met":
      return "Objective met — this ended the goal";
    case "ruled_out":
      return "Ruled out — this ended the goal as not met";
    case "goal_paused":
      return "Paused the goal";
  }
};

/**
 * What a round concluded, as a sentence, including the case where it concluded nothing.
 *
 * **A null disposition is a fact rather than a gap, and it is not the same fact as
 * `no_useful_next_action`.** That one is a planner's considered judgement; null means the
 * round stopped without recording an answer — it was interrupted, it lost its session, or
 * its tools never reached it. The wording says so instead of leaving a blank, because a
 * blank reads as "still thinking" on a round that has finished.
 */
export const roundConclusion = (
  round: Pick<PlanRoundView, "status" | "disposition">,
): string => {
  if (round.disposition !== null) return dispositionLabel(round.disposition);
  if (round.status === "running") return "Still working";
  return "It recorded no conclusion";
};

/** "2 of 5 intents added", always both numbers, zero included. */
export const budgetLine = (
  round: Pick<PlanRoundView, "budget" | "intentsAdded">,
): string =>
  `${String(round.intentsAdded)} of ${String(round.budget)} ${
    round.budget === 1 ? "intent" : "intents"
  } added`;

/** A goal-agent session's state, as the picker says it (A9 H2b, goal-loop slice 6a). */
export const sessionStateLabel = (
  state: "needs_attention" | "running" | "idle" | "ended",
): string => {
  switch (state) {
    case "needs_attention":
      return "Needs you";
    case "running":
      return "Running";
    case "idle":
      return "Idle";
    case "ended":
      return "Ended";
  }
};

/**
 * How long ago, as A8's Updated column and A9 H3's round list say it: "now", "4 min", "2 h",
 * or the date. `now` is a parameter so a test can hold the clock still.
 */
export const ageText = (at: number, now: number = Date.now()): string => {
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${String(hours)} h`;
  // Older: the app's one date form (bug-forge C2 fix 1, build 3).
  return dayText(at, now);
};

/**
 * When a session was last active, as H2b says it: the app's one date form, "today 05:39",
 * "yesterday 18:02", then the date (`dates.ts`). `now` is a parameter so a test can hold the
 * day still.
 */
export const sessionWhen = (at: number, now: number = Date.now()): string =>
  dayText(at, now);

/**
 * A goal-agent session's name in the picker: its title, or "Session N" by when it was
 * opened (the oldest is 1), since bit gives sessions no title of its own.
 */
export const sessionName = (
  session: { readonly goalSessionId: string; readonly title: string | null },
  all: readonly { readonly goalSessionId: string; readonly openedAt: number }[],
): string => {
  if (session.title !== null && session.title.trim() !== "")
    return session.title;
  const order = [...all].sort((a, b) => a.openedAt - b.openedAt);
  const at = order.findIndex(
    (each) => each.goalSessionId === session.goalSessionId,
  );
  return at < 0 ? "Session" : `Session ${String(at + 1)}`;
};

/** "Needs you · 3": how many things a goal waits on the operator for, as the server counts. */
export const needsYouLine = (goal: Pick<GoalView, "attention">): string =>
  `Needs you · ${String(goal.attention.count)}`;

/** One kind of waiting thing, counted: "2 intents to approve". */
const needWords = (
  kind: NeedsYouKind,
  count: number,
  goalEnded: boolean,
): string => {
  const of = (one: string, many: string): string =>
    `${String(count)} ${count === 1 ? one : many}`;
  switch (kind) {
    case "approval":
      return `${of("intent", "intents")} to approve or decline`;
    case "side_quest":
      // An ended goal's side-quest can only be declined (F8b fix 2, RV2-M1).
      return `${of("side-quest", "side-quests")} to ${goalEnded ? "decline" : "approve or decline"}`;
    case "triage_pending":
      return `${of("positive", "positives")} the triager could not check`;
    case "report_waiting":
      return `${of("report", "reports")} whose review failed`;
    case "outcome_unknown":
      return `outcome unknown on ${of("intent", "intents")}`;
    case "paused_for_you":
      return `${of("intent", "intents")} paused for you`;
    case "planner_question":
      return of("planner question", "planner questions");
    case "critical_action":
      return of("critical action", "critical actions");
    case "round_stopped":
      return "the last planner round was refused by a safety filter or its model";
    case "goal_paused":
      return "the goal, paused by one of its planner agents";
  }
};

/** What {@link needsYouLine}'s number is made of, for its tooltip and for a screen reader. */
export const needsYouParts = (
  goal: Pick<GoalView, "attention" | "status">,
  kinds?: readonly NeedsYouKind[],
): string =>
  goal.attention.reasons
    .filter((reason) => kinds === undefined || kinds.includes(reason.kind))
    .map((reason) =>
      needWords(reason.kind, reason.count, !goalIsOpen(goal.status)),
    )
    .join(" · ");

/** One attempt startup recovery reconciled, as the target's view lists it. */
export type AttemptRecovery = TargetView["recoveries"][number];

/**
 * Whether an intent waits on the operator because bit could not learn how its newest attempt
 * ended (bug-forge C1 fix 1, M1): still open, and that attempt `uncertain` — a server stop
 * or a restart's recovery found no outcome, and nothing has run on it since. The rule the
 * server counts a goal's `unknownOutcomes` by.
 */
export const hasUnknownOutcome = (intent: IntentView): boolean =>
  (intent.status === "open" || intent.status === "claimed") &&
  intent.attemptList.at(-1)?.status === "uncertain";

/** Overview's line for {@link GoalView.unknownOutcomes}. */
export const unknownOutcomeLine = (count: number): string =>
  `Outcome unknown on ${String(count)} ${count === 1 ? "intent" : "intents"}`;

/** How many attempts startup recovery reconciled, as a line. */
export const reconciledLine = (count: number): string =>
  `${String(count)} ${count === 1 ? "attempt" : "attempts"} reconciled after a restart`;

/**
 * What startup recovery did with one attempt, in words (the records bar's sentence, moved
 * to the attempt it is about): the verdict, then what the harness said.
 */
export const recoveryWords = (
  recovery: AttemptRecovery,
  /** The harness's own clause after the verdict: on the attempt, not in a summary. */
  withDetail = true,
): string => {
  const verdict =
    recovery.status === "uncertain"
      ? "Reconciled after a restart: its outcome is unknown. Its old write access is cut off, and no prompt was replayed."
      : recovery.disposition === "still_running"
        ? "Reconciled after a restart: the harness still reports the session running, and this server has not taken its supervision back."
        : `Reconciled after a restart: ${recovery.status}, from what the harness reported. No prompt was replayed.`;
  const detail = withDetail ? recovery.detail.trim() : "";
  return detail === ""
    ? verdict
    : `${verdict} Harness: ${detail.replace(/\.$/u, "")}.`;
};

/**
 * Whether the intent's newest attempt was started by the goal loop (slice 6c, automatic
 * dispatch): what its row in the intent list says while it runs.
 */
export const startedAutomatically = (intent: IntentView): boolean =>
  intent.attemptList.at(-1)?.startedAutomatically === true;

/** The look of an attempt's chip on the Intents tab and its transcript page (A9 H4b/H4g). */
export type AttemptChipKind =
  | "running"
  | "winding"
  | "positive"
  | "inconclusive"
  | "negative"
  | "stopped"
  | "paused"
  | "parked"
  | "failed"
  | "unknown"
  | "refused"
  | "none";

/**
 * An attempt as its row draws it (bug-forge C1, A9 H4b/H4g): the chip — its words short, a
 * planner's or a wind-down's two-word reason (phase B) — and the lead before "Worker N" that
 * says who ended it ("Stopped by planner", "Ended when you paused the goal"), or `""`.
 * {@link attemptStateLabel} stays the one-phrase form the chain's worker list uses.
 */
/** A worker's verdict as its chip says it (A12 W4): "Positive", "Negative", "Inconclusive". */
export const verdictLabel = (
  verdict: "positive" | "negative" | "inconclusive",
): string =>
  verdict === "positive"
    ? "Positive"
    : verdict === "negative"
      ? "Negative"
      : "Inconclusive";

export const attemptChip = (
  attempt: IntentView["attemptList"][number],
): AttemptChipWords => {
  const chip = attemptChipOf(attempt);
  // Why its Inconclusive verdict is inconclusive (findings loop F1), beside the chip.
  const reason =
    chip.kind === "inconclusive"
      ? reasonLabel(attemptReason(attempt))
      : undefined;
  return reason === undefined ? chip : { ...chip, reason };
};

/** An attempt's chip in words. */
export interface AttemptChipWords {
  readonly label: string;
  readonly kind: AttemptChipKind;
  readonly lead: string;
  /**
   * Why an Inconclusive attempt is inconclusive (findings loop F1): "Rate-limited". Absent
   * for any other chip, and when its worker's end named none.
   */
  readonly reason?: string;
}

const attemptChipOf = (
  attempt: IntentView["attemptList"][number],
): AttemptChipWords => {
  const windLead = (
    why: "paused" | "ended" | "completed" | "compactions",
  ): string =>
    why === "paused"
      ? "Ended when you paused the goal"
      : why === "ended"
        ? "Ended when the goal was ended"
        : why === "completed"
          ? "Ended when the goal was completed"
          : "Ended by bit: its session compacted again after it was asked to hand off";
  if (attempt.status === "running")
    return attempt.windDown == null
      ? { label: "Running", kind: "running", lead: "" }
      : {
          label: "Winding down",
          kind: "winding",
          lead: `Asked to wrap up: ${windDownReasonLabel(attempt.windDown.why).toLowerCase()}`,
        };
  if (attempt.startRefusal !== null)
    return { label: "Could not start", kind: "failed", lead: "" };
  // Parked on its report (findings loop F6c): the chip says who has the report.
  if (attempt.parked !== undefined)
    return { label: parkedLabel(attempt.parked), kind: "parked", lead: "" };
  if (attempt.stop !== null && attempt.stop.by === "planner")
    return {
      label:
        attempt.stop.reason === null || attempt.stop.reason === ""
          ? "Stopped"
          : attempt.stop.reason,
      kind: "stopped",
      lead: "Stopped by planner",
    };
  if (attempt.stop !== null)
    return {
      label: "Stopped",
      kind: "stopped",
      lead:
        attempt.stop.atGoalAgentRequest === true
          ? "Stopped by you at the goal agent's request"
          : "Stopped by you",
    };
  if (refusedAttempt(attempt))
    return { label: REFUSED, kind: "refused", lead: "" };
  if (attempt.status === "uncertain")
    return { label: "Outcome unknown", kind: "unknown", lead: "" };
  if (attempt.windDown != null) {
    const end = attempt.windDown.end ?? null;
    const lead = windLead(attempt.windDown.why);
    // A verdict its worker gave with end_attempt while winding down (bug-forge C3).
    const verdict = attempt.end?.verdict ?? null;
    // A Positive one that triage took away is not shown as one (F4 review 1, L4).
    if (verdict === "positive" && attempt.positiveDismissed === true)
      return { label: POSITIVE_DISMISSED, kind: "none", lead };
    if (verdict !== null)
      return {
        label: verdictLabel(verdict),
        kind: verdict,
        lead,
      };
    if (end === "server_stopped")
      return { label: "Server stopped", kind: "unknown", lead };
    if (end === "lost") return { label: "Session lost", kind: "unknown", lead };
    return attempt.windDown.forceStoppedAt !== null
      ? { label: "Force-stopped", kind: "stopped", lead }
      : {
          label: windDownReasonLabel(attempt.windDown.why),
          kind: "paused",
          lead,
        };
  }
  if (attempt.status === "failed")
    return { label: "Failed", kind: "failed", lead: "" };
  if (attempt.status === "interrupted")
    return { label: "Interrupted", kind: "stopped", lead: "" };
  // It was parked and has since been woken or released (F6c): it ended its turn to wait,
  // with no verdict of its own. A positive it recorded is not its result — its report's
  // verdict is, and the attempt that continues it (or the goal page) says that.
  if (wasParked(attempt))
    return { label: "Waited for a verdict", kind: "paused", lead: "" };
  if (showsPositiveDismissed(attempt))
    return { label: POSITIVE_DISMISSED, kind: "none", lead: "" };
  // The result it gave beside its verdict, in its intent's kind's words (findings loop
  // F5): a finding intent's worker that found the markers absent is "Not confirmed", in
  // the colour its verdict has.
  const result = attemptResultLabel(attempt.end?.result);
  if (result !== undefined && attempt.end?.verdict != null)
    return { label: result, kind: attempt.end.verdict, lead: "" };
  if (attempt.result === "positive")
    return { label: "Positive", kind: "positive", lead: "" };
  if (attempt.result === "inconclusive")
    return { label: "Inconclusive", kind: "inconclusive", lead: "" };
  if (attempt.result === "negative")
    return { label: "Negative", kind: "negative", lead: "" };
  return { label: "No result recorded", kind: "none", lead: "" };
};

/**
 * A worker's pill in its parts (bug-forge C1, A9 H4's Workers table): the instance's name, the
 * model as the catalogue spells it, the thinking level's label, and whether it runs with full
 * access. {@link pillWords} is the same, joined.
 */
export const pillParts = (
  pill: {
    readonly harness: string | null;
    readonly model: string | null;
    readonly thinking: string | null;
  },
  harnesses: readonly HarnessInstanceView[],
): {
  readonly harness: string;
  /** The model as every pill names it: its label, else the provider's name, else the id. */
  readonly model: string;
  /** The id as the catalogue spells it (`claude-opus-5`), for a title. */
  readonly modelId: string;
  readonly thinking: string;
  readonly fullAccess: boolean;
} => {
  const resolved = resolvePill(
    catalogueSpelling(pill, harnesses),
    harnesses,
    "worker",
  );
  return {
    harness: resolved.harness,
    model: resolved.model === "" ? "No model" : resolved.modelName,
    modelId: resolved.model,
    thinking: resolved.thinkingLabel ?? "",
    fullAccess: resolved.fullAccess,
  };
};

/**
 * One page of a list (bug-forge C1, A9 H4's footer): the rows on page `page` (0-based,
 * clamped to the last), and the range said as "1–25 of 40".
 */
export const pageOf = <T>(
  rows: readonly T[],
  page: number,
  size: number,
): {
  readonly rows: readonly T[];
  readonly page: number;
  readonly pages: number;
  readonly range: string;
} => {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const at = Math.min(Math.max(0, page), pages - 1);
  const first = at * size;
  const shown = rows.slice(first, first + size);
  return {
    rows: shown,
    page: at,
    pages,
    range:
      rows.length === 0
        ? "0 of 0"
        : `${String(first + 1)}–${String(first + shown.length)} of ${String(rows.length)}`,
  };
};

/* ── Side-quests (findings loop F8b) ─────────────────────────────────────────── */

/**
 * The side-quest mark on an intent's row (findings loop F8b; plan 2026-11-30 round 3: "by
 * the planner · side-quest"): proposed by a round's main agent as outside the goal's
 * objective. Undefined for any other intent. Its hover is the main agent's why.
 */
export const sideQuestMark = (
  intent: Pick<IntentView, "promotion">,
): { readonly why: string } | undefined =>
  isSideQuest(intent)
    ? { why: intent.promotion?.approvalReason ?? "" }
    : undefined;
