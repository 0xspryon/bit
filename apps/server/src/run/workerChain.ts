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
 * it chose none — then every worker the operator suggested, in the order suggested. Workers
 * run one after another, never side by side.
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
  type BitMessageKind,
  type HandoffAttemptOutcome,
} from "@bit/prompts";

import {
  oneLine,
  toolInputLine,
  type MessageEntry,
} from "../harness/agentHarness";
import type { AttemptRow, StoredIntent } from "../persistence/store";

/** The workers an intent's chain runs, in order. Never empty. */
export const effectiveChain = (
  intent: Pick<StoredIntent, "workers" | "suggestedWorkers">,
  defaultWorker: WorkerChoice,
): readonly IntentWorker[] => [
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
];

/** How a settled attempt is told to the next worker (A10 T4's `attempt_outcome`). */
export const handoffOutcomeOf = (
  attempt: Pick<AttemptRow, "status" | "stopped_at"> &
    Partial<Pick<AttemptRow, "stopped_by">>,
  outcomes: readonly string[],
): HandoffAttemptOutcome => {
  if (attempt.stopped_at !== null)
    return attempt.stopped_by === "planner"
      ? "when the planner stopped it"
      : "when the operator stopped it";
  if (attempt.status === "failed") return "in an error";
  if (attempt.status === "uncertain" || attempt.status === "interrupted")
    return "with its outcome uncertain";
  if (outcomes.length === 0) return "with no result recorded";
  if (outcomes.includes("inconclusive")) return "inconclusive";
  return "negative";
};

/**
 * What `read_attempt` says in place of each of bit's own messages (slice 5b fix 1, L3): what
 * it was, never its text. The next worker has its own brief; only the earlier worker's
 * words and its tool results are evidence.
 */
const BIT_MESSAGE_WORDS: Readonly<Record<BitMessageKind, string>> = {
  "importer.opening": "importer opening",
  "importer.followUp": "importer follow-up",
  "importer.resume": "importer resume",
  "goal-agent.opening": "goal agent opening",
  "goal-agent.resume": "goal agent resume",
  "planner-round": "planner round brief",
  "planner-challenger": "challenger stage brief",
  "planner-steer": "planner steer",
  "worker-attempt": "worker opening and attempt brief",
  "answer-question": "answer-question brief",
  "worker-handoff": "worker opening and next-worker handoff",
  "handoff-summary-request": "handoff summary request",
  "attempt-steer": "a steer from the planner",
  // Another worker's instruction: only that one arrived (slice 6a, as for steers).
  "goal-agent-message": "a message from the goal agent",
  "critical-action-answer": "an answer to a goal agent's critical action",
  // The planner's stop message (slice 6c): a later worker sees that it was stopped and why
  // on the attempt itself, never the message.
  "attempt-stop": "a stop message from the planner",
};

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
 * An attempt's transcript as text for `read_attempt`: each message's words, and each tool
 * call with its result, oldest first. Over {@link TRANSCRIPT_MAX_CHARS} the oldest part is
 * cut and the cut is said.
 */
export const renderTranscript = (entries: readonly MessageEntry[]): string => {
  const lines: string[] = [];
  for (const entry of entries) {
    if (entry.type === "user") {
      if (entry.text.trim() === "") continue;
      // bit's own messages are marked as bit's, so the reader can tell them from the earlier
      // worker's words and from anything an agent or a target wrote (fix 1, M1) — and only
      // named, never quoted (slice 5b fix 1, L3): an earlier worker's opening, brief,
      // handoff or steer is not evidence, and a next worker once recorded one as a finding.
      for (const piece of bitMessagePieces(entry.text)) {
        if (piece.kind === "bit")
          lines.push(`[bit sent: ${BIT_MESSAGE_WORDS[piece.messageKind]}]`);
        else if (piece.text.trim() !== "")
          lines.push(`[user] ${oneLine(piece.text, 2_000)}`);
      }
      continue;
    }
    for (const part of entry.parts) {
      switch (part._tag) {
        case "reply":
          if (part.text.trim() !== "")
            lines.push(`[assistant] ${oneLine(part.text, 2_000)}`);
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
      lines.push(`[${entry.type}] ${oneLine(entry.text, 2_000)}`);
  }
  // Every line has bit's tag made inert (fix 1, M1): a transcript is other agents' and the
  // target's text, and a `<bit_message>` in it — bit's own, or one forged by a model or a
  // target — must never read as a message from bit to the worker reading it.
  const text = lines.map(neutraliseTag).join("\n");
  if (text.length <= TRANSCRIPT_MAX_CHARS) return text;
  return `(the oldest ${String(text.length - TRANSCRIPT_MAX_CHARS)} characters are cut)\n${text.slice(-TRANSCRIPT_MAX_CHARS)}`;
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
