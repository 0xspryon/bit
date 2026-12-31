/**
 * The worker chain's pure parts (goal-loop slice 5a): which workers an intent runs, how an
 * attempt that ended is described to the next worker, and how an attempt's transcript is
 * read back for `read_attempt`.
 *
 * The chain's driving — asking a finishing worker for its handoff summary, starting the next
 * worker, ending every session at the outcome — is the run supervisor's
 * (`run/supervisor.ts`), because it needs the harness and the attempt fibers. What is here
 * has no effects and is tested on its own.
 *
 * ## The order of a chain
 *
 * The main agent's workers, in the order it stored them — or the goal's default worker when
 * it chose none — then every worker the operator suggested, in the order suggested, and last
 * the goal's fallback worker, where it names one (round workerfb1). Workers run one after
 * another, never side by side.
 */
import type {
  AttemptRunStatus,
  IntentWorker,
  ModelPill,
  WorkerChoice,
} from "@bit/contracts";
import {
  bitMessagePieces,
  neutraliseTag,
  refusedWorkerWords,
  steeredWords,
  type HandoffAttemptOutcome,
  type WorkerBefore,
} from "@bit/prompts";

import {
  oneLine,
  toolInputLine,
  type MessageEntry,
} from "../harness/agentHarness";
import {
  AttemptResult,
  CONTESTED_MARK,
  MarkerResult,
  INCONCLUSIVE_REASON_LABELS,
  POSITIVE_RESULT,
  isRefused,
  settledByResultOnly,
  type AttemptEndView,
  type InconclusiveReason,
  type IntentKind,
  type Observation,
  type RefusedWorker,
  type SafetyStop,
  type WorkerEnding,
} from "@bit/contracts";
import { Option, Schema } from "effect";
import type { AttemptRow, StoredIntent } from "../persistence/store";

/**
 * Whether a suggestion only repeats the default pill (goal port P7, P6 review L1): the same
 * instance, and no model or the pill's own. The pill then stays whole, model and thinking
 * included — a suggestion that says nothing different must not drop what the goal chose.
 */
const addsNothing = (
  suggestion: StoredIntent["suggestion"],
  pill: ModelPill,
): boolean =>
  suggestion.instanceId === pill.harness &&
  (suggestion.model === null || suggestion.model === pill.model);

/**
 * A goal-default worker of an intent that suggested an instance of its own runs on that
 * suggestion (goal port P6): the more specific choice wins. The suggestion's model goes
 * with it, and the default pill's thinking does not — a level is per model. D3/D4 apply to
 * it as to any pill: the supervisor resolves it by name and refuses it when it is not
 * configured or not ready, never falling back.
 */
export const withIntentSuggestion = (
  intent: Pick<StoredIntent, "suggestion">,
  worker: IntentWorker,
): IntentWorker =>
  worker.from === "default" &&
  intent.suggestion.instanceId !== null &&
  !addsNothing(intent.suggestion, worker.pill)
    ? {
        ...worker,
        pill: {
          harness: intent.suggestion.instanceId,
          model: intent.suggestion.model,
          thinking: null,
        },
      }
    : worker;

/**
 * A default worker as the goal's settings have it now, not as they stood when the intent's
 * round opened: the operator who changes the default worker means every worker that has not
 * started. A definition the planner named stays its choice.
 */
export const withCurrentDefault = (
  worker: IntentWorker,
  defaultWorker: WorkerChoice,
): IntentWorker =>
  worker.from === "default"
    ? {
        ...worker,
        definitionId:
          worker.followsDefault === true
            ? defaultWorker.definitionId
            : worker.definitionId,
        pill: defaultWorker.pill,
      }
    : worker;

/**
 * The workers an intent's chain runs, in order. Never empty. The goal's default worker,
 * where it is one, is as the settings have it now ({@link withCurrentDefault}), and runs on
 * the intent's own suggestion when it made one ({@link withIntentSuggestion}).
 *
 * `fallback` is the goal's fallback worker as the settings have it now, last (round
 * workerfb1): an intent's own suggested harness does not move it. Once it ran in the current
 * chain run it stays at the place it ran in (`fallbackRan`), whatever the settings say later
 * and whoever is suggested after it: `chain_index` is stored on attempts.
 */
export const effectiveChain = (
  intent: Pick<StoredIntent, "workers" | "suggestedWorkers" | "suggestion"> &
    Partial<Pick<StoredIntent, "fallbackRan">>,
  defaultWorker: WorkerChoice,
  fallback: WorkerChoice | null = null,
): readonly IntentWorker[] => {
  const workers = workersBeforeFallback(intent, defaultWorker);
  const ran = intent.fallbackRan ?? null;
  if (ran !== null)
    return [
      ...workers.slice(0, ran.index),
      ran.worker,
      ...workers.slice(ran.index),
    ];
  return fallback === null
    ? workers
    : [
        ...workers,
        {
          definitionId: fallback.definitionId,
          pill: fallback.pill,
          from: "fallback",
          stage: null,
        },
      ];
};

/** The chain without its fallback. */
const workersBeforeFallback = (
  intent: Pick<StoredIntent, "workers" | "suggestedWorkers" | "suggestion">,
  defaultWorker: WorkerChoice,
): readonly IntentWorker[] =>
  [
    ...(intent.workers.length === 0
      ? [
          {
            definitionId: defaultWorker.definitionId,
            pill: defaultWorker.pill,
            from: "default" as const,
            stage: null,
          },
        ]
      : intent.workers),
    ...intent.suggestedWorkers,
  ].map((worker) =>
    withIntentSuggestion(intent, withCurrentDefault(worker, defaultWorker)),
  );

/** How a settled attempt is told to the next worker (A10 T4's `attempt_outcome`). */
/**
 * An attempt's own end (bug-forge C3, `end_attempt`) as its views and its chain read it, or
 * `undefined` when its worker did not call it.
 */
export const attemptEndOf = (
  row: Partial<
    Pick<
      AttemptRow,
      | "end_at"
      | "end_verdict"
      | "end_reason"
      | "end_summary"
      | "end_inconclusive_reason"
      | "end_constraint_id"
      | "end_result"
      | "end_marker_results"
      | "end_outdated_fact_id"
    >
  >,
  /**
   * Every constraint of the target by id, with its rule as it reads now (surface tree
   * ST3b-2): what names the constraint an end `constraint_prohibited` cited. A view that
   * shows it passes the map; an id missing from it is a deleted constraint. A caller that
   * reads only the verdict leaves it out.
   */
  constraintRules?: ReadonlyMap<string, string>,
): AttemptEndView | undefined =>
  row.end_at === null || row.end_at === undefined
    ? undefined
    : {
        verdict: row.end_verdict ?? null,
        // Why an inconclusive verdict is inconclusive (findings loop F1), when it says.
        ...(row.end_inconclusive_reason === null ||
        row.end_inconclusive_reason === undefined
          ? {}
          : { inconclusiveReason: row.end_inconclusive_reason }),
        ...(row.end_constraint_id === null ||
        row.end_constraint_id === undefined
          ? {}
          : {
              constraint: {
                id: row.end_constraint_id,
                rule: constraintRules?.get(row.end_constraint_id) ?? null,
              },
            }),
        reason: row.end_reason ?? "",
        summary: row.end_summary ?? null,
        at: row.end_at,
        // The result it gave beside the verdict, and what it saw of each marker (F5).
        ...(isAttemptResult(row.end_result) ? { result: row.end_result } : {}),
        ...(storedMarkerResults(row.end_marker_results) === undefined
          ? {}
          : {
              markerResults: storedMarkerResults(row.end_marker_results) ?? [],
            }),
        // It disagreed with an earlier version of the fact (ST4 fix 1, RV-M2).
        ...(row.end_outdated_fact_id === null ||
        row.end_outdated_fact_id === undefined
          ? {}
          : { outdatedFactId: row.end_outdated_fact_id }),
      };

const isAttemptResult = Schema.is(AttemptResult);
const decodeMarkerResults = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(MarkerResult)),
);

/** An attempt's stored marker results, or none when the column is empty or unreadable. */
export const storedMarkerResults = (
  json: string | null | undefined,
): readonly MarkerResult[] | undefined =>
  json === null || json === undefined
    ? undefined
    : Option.getOrUndefined(decodeMarkerResults(json));

export const handoffOutcomeOf = (
  attempt: Pick<AttemptRow, "status" | "stopped_at"> &
    Partial<
      Pick<
        AttemptRow,
        | "id"
        | "stopped_by"
        | "end_at"
        | "end_verdict"
        | "end_reason"
        | "wind_down_at"
        | "wind_down_why"
        | "checked"
      >
    >,
  outcomes: readonly string[],
  /** The attempts that submitted the intent's reports (findings loop F6c), by id. */
  reportsBy: readonly string[] = [],
): HandoffAttemptOutcome => {
  if (attempt.stopped_at !== null)
    return attempt.stopped_by === "planner"
      ? "when the planner stopped it"
      : "when the operator stopped it";
  // Its model refused part of the test: its own verdict, if it gave one, is no answer.
  if (isRefused(attempt.checked))
    return "with part of the work refused, so what it did not find is no answer";
  // Its worker's own verdict (bug-forge C3) is how it ended: a positive one hands nothing on.
  const verdict = attemptEndOf(attempt)?.verdict;
  if (verdict === "negative" || verdict === "inconclusive") return verdict;
  // Wound down for its own compactions (findings loop PC): how it ended is known.
  if (attempt.wind_down_at != null && attempt.wind_down_why === "compactions")
    return "when bit ended it after its session had compacted too often";
  if (attempt.status === "failed") return "in an error";
  if (attempt.status === "uncertain" || attempt.status === "interrupted")
    return "with its outcome uncertain";
  // It submitted a report and gave no verdict of its own (F6c fix 1, L4): its turn ended
  // while the report was checked. What it recorded is no verdict — it may be a positive —
  // so the next worker is told what it did, never "negative". Its own report only: a later
  // attempt of the intent that submitted none is told as before.
  if (attempt.id !== undefined && reportsBy.includes(attempt.id))
    return "with a report submitted, before it gave its own verdict on the intent";
  if (outcomes.length === 0) return "with no result recorded";
  if (outcomes.includes("inconclusive")) return "inconclusive";
  return "negative";
};

/* ── How each worker of a chain run ended, for the fallback's turn ──────── */

/** One worker of a chain run and how it ended. */
export interface EndedWorker {
  /** Its place in the chain, 0-based. */
  readonly index: number;
  /** `null` for one that never started. */
  readonly attemptId: string | null;
  readonly ending: WorkerEnding;
  readonly refused: RefusedWorker | null;
}

type EndingRow = Pick<
  AttemptRow,
  | "id"
  | "status"
  | "chain_index"
  | "stopped_at"
  | "start_refusal"
  | "wind_down_at"
  | "wind_down_why"
  | "checked"
  | "end_at"
  | "end_verdict"
  | "end_inconclusive_reason"
>;

/** Whether nobody can say how it ended: cut off, or ended by its goal's pause. */
const cutOff = (row: EndingRow): boolean =>
  (row.status === "interrupted" || row.status === "uncertain") &&
  !(row.wind_down_at !== null && row.wind_down_why === "compactions");

const endingOf = (
  row: EndingRow,
  recorded: readonly {
    readonly outcome: string;
    readonly reason: InconclusiveReason | undefined;
  }[],
  family: string | undefined,
  voided: boolean,
): WorkerEnding => {
  if (row.stopped_at !== null) return { _tag: "stopped" };
  if (row.start_refusal !== null) return { _tag: "not_started" };
  if (isRefused(row.checked)) return { _tag: "refused", family };
  if (row.end_at !== null && row.end_verdict !== null)
    switch (row.end_verdict) {
      case "negative":
        return { _tag: "negative" };
      case "inconclusive":
        return {
          _tag: "inconclusive",
          reason: row.end_inconclusive_reason ?? undefined,
        };
      default:
        // A positive that still counts ends the chain, so this one was taken away.
        return voided
          ? { _tag: "inconclusive", reason: "triage_dismissed" }
          : { _tag: "no_answer" };
    }
  if (row.status === "failed") return { _tag: "failed" };
  if (cutOff(row)) return { _tag: "no_answer" };
  const inconclusive = recorded.find((each) => each.outcome === "inconclusive");
  if (inconclusive !== undefined)
    return { _tag: "inconclusive", reason: inconclusive.reason };
  return recorded.some((each) => each.outcome === "negative")
    ? { _tag: "negative" }
    : { _tag: "no_answer" };
};

/**
 * How each worker of one chain run ended, in the order they ran: what the fallback's turn is
 * decided from (`fallbackTurn`), and what its briefing says of them. An attempt that a later
 * one of the same worker carried on is that later one's to answer for.
 */
export const endedWorkers = (input: {
  readonly kind: IntentKind | undefined;
  /** The run's attempts, oldest first. */
  readonly attempts: readonly EndingRow[];
  /** The intent's observations that still count or are readable, any attempt's. */
  readonly observations: readonly Observation[];
  /** The workers of the run that could not start, by place. */
  readonly skipped: readonly number[];
  readonly familyOf: (attemptId: string) => string | undefined;
  /** Whether a Positive verdict of this attempt no longer stands. */
  readonly voided: (attemptId: string) => boolean;
}): readonly EndedWorker[] => {
  const ran = input.attempts.flatMap((row, at): readonly EndedWorker[] => {
    const index = row.chain_index;
    if (index === null) return [];
    const carriedOn =
      row.end_verdict === null &&
      !isRefused(row.checked) &&
      input.attempts
        .slice(at + 1)
        .some(
          (later) =>
            later.chain_index === index && later.start_refusal === null,
        );
    if (carriedOn) return [];
    const observed = input.observations.filter(
      (each) => each.provenance.attemptId === row.id,
    );
    const counts = unendedOutcomes(input.kind, observed.map(countedOutcome));
    return [
      {
        index,
        attemptId: row.id,
        ending: endingOf(
          row,
          counts.map((outcome, each) => ({
            outcome,
            reason: observed[each]?.inconclusiveReason,
          })),
          input.familyOf(row.id),
          input.voided(row.id),
        ),
        refused: refusedWorkerOf(row),
      },
    ];
  });
  return [
    ...ran,
    ...input.skipped
      .filter((index) => !ran.some((each) => each.index === index))
      .map((index): EndedWorker => ({
        index,
        attemptId: null,
        ending: { _tag: "not_started" },
        refused: null,
      })),
  ].sort((a, b) => a.index - b.index);
};

/** A refused attempt as the intent's history and page name it, or null. */
export const refusedWorkerOf = (
  row: Pick<AttemptRow, "id" | "chain_index" | "checked">,
): RefusedWorker | null =>
  row.checked?.answer === "refused"
    ? {
        attemptId: row.id,
        index: row.chain_index ?? 0,
        by: row.checked.by ?? "model",
        words: row.checked.words,
        quote: row.checked.quote,
      }
    : null;

const ENDED_WORDS: Readonly<
  Record<Exclude<WorkerEnding["_tag"], "inconclusive">, string>
> = {
  negative: "It answered no",
  refused: "It was refused",
  failed: "It failed before it gave an answer",
  not_started: "It could not start",
  no_answer: "It ended without an answer",
  stopped: "It was stopped",
};

/** The workers before the fallback, as its briefing names them. */
export const workersBefore = (
  ended: readonly EndedWorker[],
): readonly WorkerBefore[] =>
  ended.map((each) => ({
    number: each.index + 1,
    attemptId: each.attemptId,
    ended:
      each.ending._tag === "inconclusive"
        ? `It ended inconclusive${
            each.ending.reason === undefined
              ? ""
              : ` (${INCONCLUSIVE_REASON_LABELS[each.ending.reason].toLowerCase()})`
          }`
        : ENDED_WORDS[each.ending._tag],
    refused:
      each.refused === null
        ? null
        : {
            by: each.refused.by,
            words: each.refused.words,
            quote: each.refused.quote,
          },
  }));

/** What a refused worker declined, said to whoever is handed its attempt. */
export const refusalLine = (refused: RefusedWorker): string =>
  `${refusedWorkerWords(refused)} What it did not find is no answer: do not count on it.`;

/** The most a handoff brief quotes of the last worker's requests. */
export const LAST_REQUESTS = 10;

/** An attempt's last tool calls, one line each, oldest first: `- tool: input`. */
export const lastRequestsOf = (entries: readonly MessageEntry[]): string =>
  entries
    .flatMap((entry) =>
      entry.parts.flatMap((part) =>
        part._tag === "toolCall"
          ? [`- ${part.tool ?? "tool"}: ${toolInputLine(part.input, 160)}`]
          : [],
      ),
    )
    .slice(-LAST_REQUESTS)
    .join("\n");

/** The most of a transcript `read_attempt` returns, in characters: the newest part is kept. */
export const TRANSCRIPT_MAX_CHARS = 24_000;

/**
 * What a bit message of one kind was, in a transcript another worker reads: what it was,
 * never its text. Since slice 5b a worker's first message carries its definition's opening
 * ahead of the brief or the handoff.
 */
const bitKindWords = (kind: string): string =>
  kind === "worker-attempt"
    ? "the worker opening and the attempt brief"
    : kind === "worker-handoff"
      ? "the worker opening and the handoff from the worker before"
      : kind === "handoff-summary-request"
        ? "the handoff summary request"
        : kind === "attempt-steer"
          ? "a steer from the main agent, not shown to other workers"
          : kind === "goal-agent-message"
            ? "a message from the goal agent, not shown to other workers"
            : kind === "critical-action-answer"
              ? "an answer to a goal agent's critical action"
              : // The planner's stop message (slice 6c): a later worker sees on the attempt
                // that it was stopped and why, never the message.
                kind === "attempt-stop"
                ? "a stop message from the planner, not shown to other workers"
                : // What bit re-sent after a compaction (findings loop PC): that worker's
                  // state then, never this reader's instructions.
                  kind === "after-compaction"
                  ? "that worker's intent and state again, after its harness compacted the conversation"
                  : kind;

/**
 * An attempt's transcript as text for `read_attempt`: each message's words, and each tool
 * call with its result, oldest first. Over {@link TRANSCRIPT_MAX_CHARS} the oldest part is
 * cut and the cut is said. One whose model refused, or was stopped, shows each stop and
 * error where it happened (round workerfb1): that is what its reader looks for.
 */
export const renderTranscript = (
  entries: readonly MessageEntry[],
  row?: Pick<AttemptRow, "checked" | "safety_stops">,
): string => {
  const stops = row?.safety_stops ?? [];
  const ends = stops.length > 0 || isRefused(row?.checked);
  const text = linesWithStops(entries, stops, (entry) =>
    transcriptLines(entry, { ...WORKERS_TRANSCRIPT, ends }),
  ).join("\n");
  if (text.length <= TRANSCRIPT_MAX_CHARS) return text;
  return `(the oldest ${String(text.length - TRANSCRIPT_MAX_CHARS)} characters are cut)\n${text.slice(-TRANSCRIPT_MAX_CHARS)}`;
};

/** What a reader is shown of a transcript beyond what every reader is. */
export interface TranscriptReader {
  /** The most of one message's words. */
  readonly wordsMax: number;
  /** Whether an error or a safety filter's stop is a line where it happened. */
  readonly ends: boolean;
  /** Whether a steer's words are quoted: only to one who takes over that session's work. */
  readonly steers: boolean;
}

const WORKERS_TRANSCRIPT: TranscriptReader = {
  wordsMax: 2_000,
  ends: false,
  steers: false,
};

/** The line for a stop, where the transcript or bit's own row holds one. */
export const safetyStopLine = (words: string): string =>
  neutraliseTag(`[a safety filter stopped it here] ${oneLine(words, 600)}`);

/** How far apart a stop's time on its row and in the transcript may be and still be one. */
const SAME_STOP_MS = 15_000;

/** A session's messages in lines, with the stops its harness did not store put in by time. */
export const linesWithStops = (
  entries: readonly MessageEntry[],
  stops: readonly SafetyStop[],
  linesOf: (entry: MessageEntry) => readonly string[],
): readonly string[] => {
  const left = [...stops].sort((a, b) => a.at - b.at);
  for (const entry of entries) {
    if (entry.safetyStop === undefined) continue;
    const same = left.findIndex(
      (stop) =>
        entry.at === undefined || Math.abs(stop.at - entry.at) <= SAME_STOP_MS,
    );
    if (same !== -1) left.splice(same, 1);
  }
  const lines: string[] = [];
  for (const entry of entries) {
    const at = entry.at;
    if (at !== undefined)
      while (left[0] !== undefined && left[0].at < at)
        lines.push(safetyStopLine(left.shift()?.words ?? ""));
    lines.push(...linesOf(entry));
  }
  lines.push(...left.map((stop) => safetyStopLine(stop.words)));
  return lines;
};

/** One message of a transcript in lines: see {@link renderTranscript}. */
export const transcriptLines = (
  entry: MessageEntry,
  reader: TranscriptReader,
): readonly string[] => {
  const lines: string[] = [];
  if (entry.type === "user" && entry.marker === "compacted") {
    // A compaction's summary (bug-forge E, C4 review 2 L2): the harness's account of the
    // conversation before it, earlier attempts' work included — never this attempt's own.
    lines.push(
      `[harness compacted the conversation; this summary covers everything before it, earlier attempts included] ${oneLine(entry.text, 2_000)}`,
    );
  } else if (entry.type === "user") {
    // bit's own messages are marked as bit's, so the reader can tell them from the earlier
    // worker's words and from anything an agent or a target wrote (fix 1, M1) — and are
    // **named, never quoted** (goal port P5, slice 5b's L3): a brief, a handoff or a steer
    // was addressed to that worker, and its words read by the next one were acted on as
    // if they were its own instructions (5b review 2: a GLM worker 2 followed worker 1's
    // steer). A fallback main agent is the one reader a steer's words are for: it takes
    // over the work they steered (round fallback1).
    if (entry.text.trim() !== "")
      for (const piece of bitMessagePieces(entry.text)) {
        if (piece.kind === "bit")
          lines.push(
            reader.steers && piece.messageKind === "planner-steer"
              ? `[the goal agent sent] ${oneLine(steeredWords(piece.framing), 2_000)}`
              : `[bit sent: ${bitKindWords(piece.messageKind)}]`,
          );
        else if (piece.text.trim() !== "")
          lines.push(`[user] ${oneLine(piece.text, 2_000)}`);
      }
  } else {
    for (const part of entry.parts) {
      switch (part._tag) {
        case "reply":
          if (part.text.trim() !== "")
            lines.push(`[assistant] ${oneLine(part.text, reader.wordsMax)}`);
          break;
        case "toolCall":
          lines.push(
            `[tool call] ${part.tool ?? "tool"}: ${toolInputLine(part.input, 400)}`,
          );
          break;
        case "toolResult":
          lines.push(
            `[tool result${part.failed ? ", failed" : ""}] ${oneLine(part.output, 600)}`,
          );
          break;
        default:
          break;
      }
    }
    if (entry.parts.length === 0 && entry.text.trim() !== "")
      lines.push(`[${entry.type}] ${oneLine(entry.text, reader.wordsMax)}`);
    if (reader.ends && entry.safetyStop !== undefined)
      lines.push(safetyStopLine(entry.safetyStop));
    else if (reader.ends && entry.error !== undefined)
      lines.push(
        `[the session failed here] ${oneLine(entry.error.trim() === "" ? "no reason given" : entry.error, 600)}`,
      );
  }
  // Every line has bit's tag made inert (fix 1, M1): a transcript is other agents' and the
  // target's text, and a `<bit_message>` in it — bit's own, or one forged by a model or a
  // target — must never read as a message from bit to the worker reading it.
  return lines.map(neutraliseTag);
};

/** What ran, as a pill: the harness instance, the model and the thinking level. */
export const attemptPill = (
  row: Pick<AttemptRow, "harness_instance_id" | "model_id" | "model_options">,
): ModelPill => {
  let thinking: string | null = null;
  if (row.model_options !== null) {
    try {
      const options = JSON.parse(row.model_options) as readonly {
        readonly id: string;
        readonly value: string;
      }[];
      thinking = options[0]?.value ?? null;
    } catch {
      thinking = null;
    }
  }
  return {
    harness: row.harness_instance_id,
    model: row.model_id,
    thinking,
  };
};

/** An attempt's status, as the wire spells it. Anything unknown reads `uncertain`. */
export const attemptRunStatus = (status: string): AttemptRunStatus =>
  status === "running" ||
  status === "succeeded" ||
  status === "failed" ||
  status === "interrupted" ||
  status === "uncertain"
    ? status
    : "uncertain";

/** One worker as a line: `harness › model › thinking`. */
export const pillText = (pill: ModelPill): string =>
  [pill.harness ?? "default harness", pill.model ?? "default model"]
    .concat(pill.thinking === null ? [] : [pill.thinking])
    .join(" › ");

/**
 * One positive that was dismissed **after** it was recorded — by a re-triage or by the
 * operator — as another worker is told it (findings loop F4): who dismissed it and why, in
 * one line. One wording for the three places that say it, so they agree (F4 review 1, L1):
 * the next worker's handoff, a fresh first worker's brief, and `list_attempts`.
 *
 * `of` names whose positive it was: "this attempt" in a handoff, which is about one attempt;
 * "attempt 2" where several are listed.
 */
export const lateDismissalLine = (
  claim: {
    readonly testedClaim: string;
    readonly reason: string | null;
    readonly decidedBy: "triager" | "operator" | null;
    /** A result the attempt ended with (findings loop F5), not a positive it recorded. */
    readonly subject?: "observation" | "result" | undefined;
    /** Set when bit gave up checking it instead (round yolo1): nobody dismissed it. */
    readonly uncheckedAt?: number | null | undefined;
  },
  of = "this attempt",
): string =>
  claim.uncheckedAt != null
    ? `${claim.subject === "result" ? `The result ${of} ended with` : `A positive ${of} recorded`} ("${oneLine(claim.testedClaim, 160)}") is unchecked: bit could not check it, so it counts as inconclusive. It is not shown to be wrong.`
    : `${claim.subject === "result" ? `The result ${of} ended with` : `A positive ${of} recorded`} ("${oneLine(claim.testedClaim, 160)}") was dismissed afterwards by ${claim.decidedBy === "operator" ? "the operator" : "the triager"}, so it does not count: ${oneLine(claim.reason ?? "no reason recorded", 400)}`;

/**
 * One observation its worker's own result check contests, as another agent is told it
 * (F5 review 1, L8 / M3): which observation, who dismissed the result over a request it
 * cites, and why. It is not dismissed — bit does not decide which check was right — so
 * the line asks for it to be checked, not ignored. One wording for the two places that
 * say it (F5 review 2, L4): the next worker's handoff and `list_attempts`.
 *
 * `of` names whose observation it is: "this attempt" on an attempt's own row, "attempt 2"
 * in a handoff, which sits inside the intent's text. `by` names the attempt whose result
 * it was when that is another attempt of the same harness session (L5); absent, it was
 * the observation's own.
 */
export const contestedLine = (
  observation: {
    readonly observationId: string;
    readonly testedClaim: string;
    readonly triage?:
      | {
          readonly contested?:
            | {
                readonly reason: string | null;
                readonly decidedBy: "triager" | "operator" | null;
              }
            | undefined;
        }
      | undefined;
  },
  of = "this attempt",
  by?: string,
): string =>
  `An observation ${of} recorded (${observation.observationId}: "${oneLine(observation.testedClaim, 160)}") is ${CONTESTED_MARK}: ${observation.triage?.contested?.decidedBy === "operator" ? "the operator" : "the triager"} dismissed the result ${
    by !== undefined
      ? `${by} ended with, in the same worker session,`
      : of === "this attempt"
        ? "the attempt ended with"
        : `${of} ended with`
  } over a request it cites — ${oneLine(observation.triage?.contested?.reason ?? "no reason recorded", 400)} It still stands as an observation; check it yourself before you build on it.`;

/**
 * Every attempt of `attemptId`'s harness session, from an intent's attempts: itself, the
 * attempts whose session it reopened and those that reopened its own (F5 review 2, L5). A
 * session is only ever reopened on its own intent.
 */
export const sessionAttemptIds = (
  attemptId: string,
  intentAttempts: readonly {
    readonly id: string;
    readonly continues_attempt_id?: string | null | undefined;
  }[],
): ReadonlySet<string> => {
  const before = new Map(
    intentAttempts.map(
      (row) => [row.id, row.continues_attempt_id ?? null] as const,
    ),
  );
  const opener = (id: string): string => {
    let root = id;
    for (let hops = 0; hops < 64; hops += 1) {
      const earlier = before.get(root) ?? null;
      if (earlier === null) break;
      root = earlier;
    }
    return root;
  };
  const root = opener(attemptId);
  return new Set([
    attemptId,
    ...intentAttempts
      .filter((row) => opener(row.id) === root)
      .map((row) => row.id),
  ]);
};

/**
 * The contested observations of one attempt's harness session, one line each, as its
 * handoff and its `list_attempts` row say them. `own` limits them to the attempt's own
 * observations (a row of `list_attempts`, where every attempt has its row); a handoff
 * tells the whole session's, since the next worker is handed one attempt and the
 * session's earlier attempts were the same worker.
 */
export const contestedLines = (input: {
  readonly attemptId: string;
  readonly intentAttempts: readonly {
    readonly id: string;
    readonly continues_attempt_id?: string | null | undefined;
  }[];
  readonly observations: readonly Observation[];
  /**
   * Whose observations: the attempt's own, its harness session's, or — for a worker that
   * starts with no handoff (F5 review 3, L2) — every attempt's of the intent.
   */
  readonly scope: "attempt" | "session" | "intent";
  /** How the lines name the attempt itself: "this attempt", or its number. */
  readonly self: string;
}): readonly string[] => {
  const session =
    input.scope === "session"
      ? sessionAttemptIds(input.attemptId, input.intentAttempts)
      : input.scope === "intent"
        ? new Set(input.intentAttempts.map((row) => row.id))
        : new Set([input.attemptId]);
  const named = (attemptId: string): string => {
    if (attemptId === input.attemptId) return input.self;
    const at = input.intentAttempts.findIndex((row) => row.id === attemptId);
    return at < 0 ? `attempt ${attemptId}` : `attempt ${String(at + 1)}`;
  };
  return input.observations
    .filter(
      (observation) =>
        observation.triage?.contested !== undefined &&
        session.has(observation.provenance.attemptId),
    )
    .map((observation) =>
      contestedLine(
        observation,
        named(observation.provenance.attemptId),
        observation.triage?.contested?.byAttemptId === undefined
          ? undefined
          : named(observation.triage.contested.byAttemptId),
      ),
    );
};

/**
 * Whether an attempt's own Positive verdict still stands (findings loop F4): not when triage
 * took a positive of its away and none is left. The rule `chainRunOutcomes` holds in SQL
 * and the chain's step holds for the claimed attempt, as the reads say it (F4 review 1,
 * L1 and L4): such an attempt is not "positive" to an agent listing attempts, nor to the
 * operator reading its chip.
 */
export const positiveVerdictVoided = (attempt: {
  readonly endVerdict: string | null;
  /** The outcomes of the observations that still count for it. */
  readonly outcomes: readonly string[];
  /** Whether any positive of its was dismissed, in its call or afterwards. */
  readonly dismissed: boolean;
  /**
   * Whether the **result** it ended with was dismissed after its end (findings loop F5): a
   * fact check "confirmed", a verification "reproduced". The verdict then rests on
   * nothing, whatever positive observations of the attempt still stand.
   */
  readonly resultDismissed?: boolean | undefined;
  /**
   * Its intent's kind and the result it ended with (F5 review 1, F1). On a fact check or a
   * verification a Positive verdict stands only beside the kind's own positive result
   * (`POSITIVE_RESULT`). Absent: an exploration intent, which has no such rule.
   */
  readonly kind?: IntentKind | undefined;
  readonly endResult?: string | null | undefined;
}): boolean =>
  attempt.endVerdict === "positive" &&
  (attempt.resultDismissed === true ||
    (attempt.dismissed && !attempt.outcomes.includes("positive")) ||
    (attempt.kind !== undefined &&
      settledByResultOnly(attempt.kind) &&
      attempt.endResult !== POSITIVE_RESULT[attempt.kind]));

/**
 * What an attempt that gave **no verdict** counts as, from the observations it recorded
 * (F5 review 1, F1): those observations for an exploration or a finding intent, and
 * **nothing** for a fact check or a verification — there only an end's result settles the
 * intent, so a worker that recorded a positive and never ended, or was stopped before its
 * end was written, has confirmed nothing. The rule `chainRunOutcomes` holds in SQL.
 */
export const unendedOutcomes = (
  kind: IntentKind | undefined,
  outcomes: readonly string[],
): readonly string[] =>
  kind !== undefined && settledByResultOnly(kind) ? [] : outcomes;

/**
 * Whether a recorded positive stopped counting after it was recorded: triage dismissed it, or
 * bit could not check it and gave up (round yolo1).
 */
export const stoppedCounting = (claim: {
  readonly status: string;
  readonly observationId: string | null;
  readonly uncheckedAt: number | null;
}): boolean =>
  claim.observationId !== null &&
  (claim.status === "dismissed" || claim.uncheckedAt !== null);

/** What an observation counts as: a positive bit gave up checking is inconclusive. */
export const countedOutcome = (observation: {
  readonly outcome: string;
  readonly triage?: { readonly unchecked?: true | undefined } | undefined;
}): string =>
  observation.outcome === "positive" && observation.triage?.unchecked === true
    ? "inconclusive"
    : observation.outcome;

export const isDismissedResult = (claim: {
  readonly status: string;
  readonly subject?: "observation" | "result" | undefined;
  readonly observationId: string | null;
  readonly uncheckedAt?: number | null | undefined;
}): boolean =>
  claim.subject === "result" &&
  (claim.status === "dismissed" || claim.uncheckedAt != null) &&
  claim.observationId !== null;
