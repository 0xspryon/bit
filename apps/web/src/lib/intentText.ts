/**
 * One intent in words, for its unfolded row on the Intents tab and for its own page (A20),
 * pure so a test reads them without a DOM. The chain is the server's fields said aloud, never
 * re-derived: `chain` is the workers in order, `chainNext` the next one while it runs, and
 * each attempt names the worker it ran as (`chainIndex`).
 */
import {
  DECIDING_AGENT_WORDS,
  isRefused,
  isWithdrawal,
  refusalWords,
  type AttemptCheck,
  type HarnessInstanceView,
  type IntentAttemptView,
  type IntentClosure,
  type IntentHistoryEntry,
  type IntentView,
  type ObservationTriage,
} from "@bit/contracts";

import {
  attemptStateLabel,
  dimensionShort,
  durationText,
  pillParts,
  pillWords,
  ranAsPlanned,
} from "./goalFormat";

/** "Worker 2", or `none` for an attempt no chain worker ran. */
export const workerName = (
  attempt: Pick<IntentAttemptView, "chainIndex">,
  none = "Worker",
): string =>
  attempt.chainIndex === null
    ? none
    : `Worker ${String(attempt.chainIndex + 1)}`;

/** Which attempt of this intent an id is, by number: "attempt 3", or "" for none of it. */
export const attemptNumber = (
  intent: Pick<IntentView, "attemptList">,
  attemptId: string,
): string => {
  const found = intent.attemptList.find((each) => each.attemptId === attemptId);
  return found === undefined ? "" : `attempt ${String(found.number)}`;
};

/**
 * An observation's number on the target, `13`, from its id: the store spells it
 * `obs_<sequence>_<attempt>`. `undefined` for an id that is not one of those.
 */
export const observationNumber = (
  observationId: string,
): number | undefined => {
  const found = /^obs_(\d+)(?:_|$)/u.exec(observationId)?.[1];
  return found === undefined ? undefined : Number(found);
};

/** "#13", or the id itself when it holds no number. */
export const observationLabel = (observationId: string): string => {
  const number = observationNumber(observationId);
  return number === undefined ? observationId : `#${String(number)}`;
};

/**
 * Why an observation is contested, as a sentence (F5 review 1, L8 / M3): who dismissed which
 * attempt's result over a request it cites, and why. The result is its own attempt's, or —
 * after a pause or a Resume — that of another attempt of the same harness session (F5 review
 * 2, L5), which is then named.
 */
export const contestedWhy = (
  intent: Pick<IntentView, "attemptList">,
  contested: NonNullable<ObservationTriage["contested"]>,
): string =>
  `${contested.decidedBy === "operator" ? "You" : "The triager"} dismissed the result ${
    contested.byAttemptId === undefined
      ? "this attempt ended with"
      : `${attemptNumber(intent, contested.byAttemptId) || "another attempt"} ended with, in the same worker session,`
  } over a request this observation cites${contested.reason === null ? "" : `: ${contested.reason}`} The observation still stands; bit does not decide between the two checks.`;

/** What came of a goal agent's critical request (slice 6a), in a few words. */
export const criticalOutcome = (
  request: IntentAttemptView["criticalRequests"][number],
): string => {
  const stop = request.kind === "stop";
  switch (request.state) {
    case "pending":
      return "waiting on you";
    case "approved":
      // An approval bit could not confirm says so (slice 6a fix 4, F1).
      if (request.outcome?.startsWith("uncertain") === true)
        return stop
          ? "stop uncertain: bit could not confirm it was stopped"
          : "delivery uncertain: bit could not confirm it reached the worker. It may have; check the worker before approving it again";
      return stop ? "stopped by you" : "approved by you";
    case "read_only":
      return "you chose read-only instead; nothing was sent";
    case "denied":
      return stop
        ? "you did not stop it"
        : `you did not approve it; nothing was sent${request.outcome === null ? "" : ` (${request.outcome})`}`;
    case "dismissed":
      return stop
        ? "put away; nothing was stopped"
        : "put away; nothing was sent";
    case "withdrawn":
      // The stored outcome already starts "withdrawn: " (goal port P7, live): said once.
      return `withdrawn${request.outcome === null ? "" : `: ${request.outcome.replace(/^withdrawn: /, "")}`}`;
  }
};

/**
 * Who rejected or declined an intent, for the operator's own pages: "by you", or the agent
 * that decided it while the goal was in YOLO mode (round yolo1).
 */
export const rejectedBy = (rejection: IntentView["rejection"]): string =>
  rejection?.by === undefined
    ? "by you"
    : `by the ${DECIDING_AGENT_WORDS[rejection.by.agent]}`;

/**
 * What a chain worker actually ran on (fix 1 nit): its latest attempt's pill, with the planned
 * one beside it when the operator's Run override changed what the chain named. A field the
 * chain left to the default is not a difference.
 */
export const ranAs = (
  intent: IntentView,
  index: number,
  planned: IntentView["chain"][number]["pill"],
  harnesses: readonly HarnessInstanceView[],
): { readonly actual: string; readonly planned: string | null } | null => {
  const last = intent.attemptList
    .filter((attempt) => attempt.chainIndex === index)
    .at(-1);
  if (last === undefined) return null;
  return {
    actual: pillWords(last.pill, harnesses),
    planned: ranAsPlanned(planned, last.pill)
      ? null
      : pillWords(planned, harnesses),
  };
};

/** What one chain worker came to: its attempts, running, next, or to come. */
export const workerState = (intent: IntentView, index: number): string => {
  const ran = intent.attemptList.filter(
    (attempt) => attempt.chainIndex === index,
  );
  const running = ran.find((attempt) => attempt.status === "running");
  if (running !== undefined) return "running now";
  const last = ran.at(-1);
  if (last !== undefined) {
    // Only the label's own first letter: a planner's two-word reason keeps its case
    // ("stopped by planner · Looping", goal port B1, live).
    const label = attemptStateLabel(last);
    return `${label.charAt(0).toLowerCase()}${label.slice(1)}`;
  }
  if (intent.chain[index]?.from === "fallback") {
    // It has not run in this run of the chain (round workerfb1).
    if (intent.fallbackTurn?.runs === false) return "skipped";
    if (intent.status !== "claimed" && intent.status !== "open")
      return "not needed";
    if (intent.fallbackTurn === undefined) return "runs only if needed";
  }
  if (intent.status === "claimed" && intent.chainNext === index) return "next";
  return intent.status === "claimed" || intent.status === "open"
    ? "queued"
    : "not run";
};

/**
 * Why the goal's fallback worker ran, or was skipped, for its line in the chain (round
 * workerfb1); "" before its turn, and for any other worker.
 */
export const fallbackWhy = (
  intent: Pick<IntentView, "chain" | "fallbackTurn">,
  index: number,
): string => {
  const turn = intent.fallbackTurn;
  if (turn === undefined || intent.chain[index]?.from !== "fallback") return "";
  return `${turn.runs ? "Needed:" : "Skipped:"} ${turn.why}`;
};

/** A sentence's words without the end mark a fuller sentence gives it. */
const unended = (words: string): string => words.trim().replace(/[.\s]+$/u, "");

/** Who refused and what, as one line: "its model refused: the second coupon". */
export const refusalLine = (
  check: Pick<AttemptCheck, "by" | "words">,
): string => {
  const said = unended(check.words);
  return `${refusalWords(check.by ?? "model")}${said === "" ? "" : `: ${said}`}`;
};

/**
 * What was found of a worker's run (round workerfb1), for the lines under its attempt:
 * refused, with its own words when the evaluator quoted them, or not checked. `undefined`
 * while nobody looked, and for one that did not refuse.
 */
export const attemptCheckNote = (
  attempt: Pick<IntentAttemptView, "check" | "result" | "end">,
): { readonly line: string; readonly quote: string } | undefined => {
  const { check } = attempt;
  if (check === undefined || check.answer === "not_refused") return undefined;
  if (!isRefused(check)) {
    const said = unended(check.words);
    return {
      line: `Not checked: bit could not find out whether its model refused anything${said === "" ? "" : `: ${said}`}. What it recorded stands.`,
      quote: "",
    };
  }
  const verdict = attempt.end?.verdict ?? null;
  const who = refusalLine(check);
  return {
    line: `${who.slice(0, 1).toUpperCase()}${who.slice(1)}. ${
      attempt.result === "positive"
        ? "Its positive stands; nothing else it recorded counts."
        : verdict === null
          ? "What it recorded does not count."
          : `It ended ${verdict === "negative" ? "Negative" : "Inconclusive"}, which does not count.`
    }`,
    quote: check.quote ?? "",
  };
};

/**
 * The open question it answers (fun, R1-L7): its words and the node it is about, from the
 * goal's observations; a question they no longer list reads by its address.
 */
export const openQuestion = (
  intent: Pick<IntentView, "addressesDimension">,
  observations: readonly {
    readonly untestedDimensions: readonly {
      readonly address: string;
      readonly text: string;
      readonly about?: string | undefined;
    }[];
  }[],
):
  { readonly text: string; readonly about: string | undefined } | undefined => {
  const address = intent.addressesDimension;
  if (address === null) return undefined;
  for (const observation of observations) {
    const found = observation.untestedDimensions.find(
      (dimension) => dimension.address === address,
    );
    if (found !== undefined) return { text: found.text, about: found.about };
  }
  return { text: dimensionShort(address), about: undefined };
};

type Rounds = readonly { readonly roundId: string; readonly number: number }[];

/** The round that drafted it, by number, from the goal's rounds (H4: "Round 4 · Main agent"). */
export const generatedIn = (intent: IntentView, rounds: Rounds): string => {
  // A draft the main agent closed was never promoted: its round is the closure's.
  const roundId = intent.promotion?.roundId ?? intent.closure?.roundId;
  if (roundId === undefined) return "You";
  const round = rounds.find((each) => each.roundId === roundId);
  return round === undefined
    ? "A planner round · Main agent"
    : `Round ${String(round.number)} · Main agent`;
};

/**
 * The note its round wrote with it, or "". A closed draft's note is its closure's reason
 * (`close_draft` stores both), which the Closed by planner box quotes: said once, there.
 */
export const promotionNote = (intent: IntentView): string => {
  const note = intent.promotion?.note ?? "";
  return intent.status === "closed_by_planner" &&
    intent.closure?.reason === note
    ? ""
    : note;
};

/** Who holds a claimed intent, and since when; `undefined` while nobody does. */
export const holderOf = (
  intent: IntentView,
  now: number,
): { readonly words: string; readonly parked: boolean } | undefined => {
  if (intent.status !== "claimed") return undefined;
  const holder = intent.attemptList.find(
    (attempt) => attempt.attemptId === intent.claimedByAttemptId,
  );
  if (holder === undefined) return undefined;
  const worker = `Worker ${String((holder.chainIndex ?? 0) + 1)}`;
  // Its worker is parked (findings loop F6c): it holds the intent, and waits.
  return intent.parked === undefined
    ? {
        words: `claimed by ${worker}, ${durationText(holder.startedAt, now)} ago`,
        parked: false,
      }
    : {
        words: `held by ${worker}, parked ${durationText(intent.parked.since, now)} ago`,
        parked: true,
      };
};

/** An Open intent's place among those that start by themselves: "Next", "2nd in line". */
export const placeWords = (place: number): string => {
  if (place <= 1) return "Next";
  const teen = place % 100 >= 11 && place % 100 <= 13;
  const ending = teen
    ? "th"
    : ({ 1: "st", 2: "nd", 3: "rd" }[place % 10] ?? "th");
  return `${String(place)}${ending} in line`;
};

/**
 * What a planner's closure stands on, after "Closed by planner · ": the attempts it cites,
 * and that it withdrew an open intent (round intentorder), which may cite none.
 */
export const closureWords = (closure: IntentClosure): string => {
  const count = closure.attemptIds.length;
  const cites = `cites ${count === 1 ? "1 attempt" : `${String(count)} attempts`}`;
  if (!isWithdrawal(closure)) return cites;
  return `withdrawn before it started${count === 0 ? "" : ` · ${cites}`}`;
};

/** The round that closed it, by number: ", round 4", or "". */
export const closedInRound = (intent: IntentView, rounds: Rounds): string => {
  const round = rounds.find((each) => each.roundId === intent.closure?.roundId);
  return round === undefined ? "" : `, round ${String(round.number)}`;
};

/**
 * The attempts a closing main agent cited (A9 H4d2, bug-forge C1 fix 1, M3), looked up across
 * the goal's intents — they are usually another intent's. One it cannot find (the list not
 * read yet, or an attempt of another goal) is still listed, by its transcript.
 */
export const citedAttempts = (
  intent: IntentView,
  intents: readonly IntentView[],
): readonly {
  readonly attemptId: string;
  readonly attempt: IntentAttemptView | undefined;
  readonly of: IntentView | undefined;
}[] =>
  (intent.closure?.attemptIds ?? []).map((attemptId) => {
    for (const each of intents) {
      const attempt = each.attemptList.find(
        (candidate) => candidate.attemptId === attemptId,
      );
      if (attempt !== undefined) return { attemptId, attempt, of: each };
    }
    return { attemptId, attempt: undefined, of: undefined };
  });

/**
 * The chip a running attempt's newest report gives it (findings loop F6b-2, A9b K3b and K3c):
 * Being triaged, Under review, Fixing report; a review that failed is Review failed in
 * warning, whether or not its worker still runs. None for a parked attempt, whose own chip
 * already says who has the report (F6c).
 */
export const reportChip = (
  intent: Pick<IntentView, "reports">,
  attempt: IntentAttemptView,
): { readonly label: string; readonly tone: string } | undefined => {
  const newest = (intent.reports ?? [])
    .filter((report) => report.attemptId === attempt.attemptId)
    .at(-1);
  if (newest === undefined || attempt.parked !== undefined) return undefined;
  if (newest.state === "review_failed")
    return {
      label: newest.stage === "triage" ? "Triage failed" : "Review failed",
      tone: "pending",
    };
  if (attempt.status !== "running") return undefined;
  switch (newest.state) {
    case "received":
    case "triaging":
      return { label: "Report being triaged", tone: "" };
    case "reviewing":
      return { label: "Under review", tone: "" };
    case "returned":
    case "dismissed":
      return { label: "Fixing report", tone: "" };
    default:
      return undefined;
  }
};

/**
 * Whose session a fresh start could not reopen (bug-forge C4, F6c): the parked worker's when
 * the attempt it continues from was parked, else the paused one's.
 */
export const startedFreshFrom = (
  intent: Pick<IntentView, "attemptList">,
  attempt: IntentAttemptView,
): "parked" | "paused" =>
  (intent.attemptList.find((each) => each.attemptId === attempt.resumedFrom)
    ?.parkedAt ?? null) !== null
    ? "parked"
    : "paused";

/**
 * The worker still to come (H4b's "Next · Queued"): the chain's next one while it runs, or on
 * an open intent the first worker no attempt has run yet. `undefined` for none.
 */
export const nextWorker = (
  intent: IntentView,
):
  | { readonly index: number; readonly worker: IntentView["chain"][number] }
  | undefined => {
  if (intent.status !== "open" && intent.status !== "claimed") return undefined;
  if (intent.attemptList.length === 0) return undefined;
  const index =
    intent.chainNext ??
    intent.chain.findIndex(
      (_, at) =>
        !intent.attemptList.some((attempt) => attempt.chainIndex === at),
    );
  if (index < 0 || index >= intent.chain.length) return undefined;
  if (
    intent.attemptList.some(
      (attempt) => attempt.chainIndex === index && attempt.status === "running",
    )
  )
    return undefined;
  const worker = intent.chain[index];
  // The goal's fallback is queued only once it is its turn (round workerfb1).
  return worker === undefined ||
    (worker.from === "fallback" && intent.chainNext !== index)
    ? undefined
    : { index, worker };
};

/** A worker's thinking and access, as one cell says them: "Default · full access". */
export const thinkingWords = (parts: {
  readonly thinking: string;
  readonly fullAccess: boolean;
}): string =>
  [parts.thinking, parts.fullAccess ? "full access" : ""]
    .filter((word) => word !== "")
    .join(" · ");

/**
 * The chain worker's own definition, when the attempt ran as another one (slice 5b fix 1, M1:
 * Resume in another worker… "Runs as"); `undefined` when it ran as its own.
 */
export const plannedDefinition = (
  intent: Pick<IntentView, "chain">,
  attempt: IntentAttemptView,
): string | undefined => {
  const own =
    attempt.chainIndex === null
      ? undefined
      : intent.chain[attempt.chainIndex]?.definitionId;
  return own === undefined || own === attempt.definitionId ? undefined : own;
};

/** Which attempt it carries on, and how: "continues attempt 2 in the same session", or "". */
export const carriesOn = (
  intent: Pick<IntentView, "attemptList">,
  attempt: IntentAttemptView,
): string => {
  // It reopened that attempt's harness session (bug-forge C4).
  if ((attempt.continuesAttempt ?? null) !== null)
    return `continues attempt ${String(attempt.continuesAttempt?.number)} in the same session`;
  if (attempt.resumedFrom === null) return "";
  return `resumed from ${attemptNumber(intent, attempt.resumedFrom) || attempt.resumedFrom}`;
};

/**
 * What an attempt's second line adds on its intent's page (A20 review): its first line has the
 * worker, the harness and the model, so this is what they leave out.
 */
export const attemptMore = (
  intent: Pick<IntentView, "attemptList" | "chain">,
  attempt: IntentAttemptView,
  harnesses: readonly HarnessInstanceView[],
): readonly string[] => {
  const planned = plannedDefinition(intent, attempt);
  return [
    thinkingWords(pillParts(attempt.pill, harnesses)),
    attempt.definitionId === "worker" && planned === undefined
      ? ""
      : `runs as ${attempt.definitionId}${planned === undefined ? "" : ` (planned: ${planned})`}`,
    attempt.startedAutomatically === true ? "started automatically" : "",
    carriesOn(intent, attempt),
  ].filter((part) => part !== "");
};

/**
 * What a folded attempt says of itself on its intent's page (A20): the one thing under it
 * that explains it. Its chip already has the outcome. "" when nothing under it does.
 */
export const attemptInShort = (attempt: IntentAttemptView): string => {
  if (attempt.startRefusal !== null)
    return `Could not start: ${attempt.startRefusal}`;
  if (isRefused(attempt.check) && attempt.check !== undefined) {
    const line = refusalLine(attempt.check);
    return attempt.check.quote === null
      ? `${line.slice(0, 1).toUpperCase()}${line.slice(1)}`
      : `“${attempt.check.quote}”`;
  }
  if (attempt.failure !== null) return attempt.failure;
  if (attempt.stop !== null && attempt.stop.by !== "planner")
    return attempt.stop.atGoalAgentRequest === true
      ? (attempt.stop.goalAgentReason ?? "")
      : (attempt.stop.reason ?? "");
  if (attempt.handoff?.state === "stored") return "Handoff summary";
  if (attempt.conditions !== "") return `Conditions: ${attempt.conditions}`;
  return "";
};

/** Who wrote a line of an intent's history. */
export const historyWho = (who: IntentHistoryEntry["who"]): string =>
  who === "you"
    ? "You"
    : who === "planner"
      ? "Planner"
      : who === "goal_agent"
        ? "Goal agent"
        : "Agent loop";

/** The attempt whose marker results are shown, by number, when one has reported them. */
export const markersFrom = (
  intent: Pick<IntentView, "markers">,
): number | undefined =>
  (intent.markers ?? []).find((marker) => marker.attemptNumber !== undefined)
    ?.attemptNumber;
