/**
 * Read-only access to attempts (goal-loop slice 5a, decision 3): `list_attempts` and
 * `read_attempt` for a worker, `read_attempt` for a planner round's main agent.
 *
 * ## Scoped in code, by the credential
 *
 * A worker reads **the attempts of its own intent** and no other: the intent comes from its
 * attempt credential (`McpInvocation`), never from an argument, and an attempt of another
 * intent is refused `not_yours`. A main agent reads **the attempts of its own goal**: an
 * attempt whose intent is under another goal is refused the same way. No other caller kind
 * reaches these handlers.
 *
 * ## What an attempt reads as
 *
 * Its status, the worker it ran as, its handoff summary (or why there is none), its
 * observations, the steers it received, and its transcript **as far as bit can read it**:
 * the harness's own message log. A transcript that is gone from disk (or a harness this
 * server does not run any more) is said plainly rather than left out.
 *
 * V2: bit keeps no copy of a transcript. Persisting each attempt's transcript to disk when
 * it settles would let `read_attempt` answer after the harness has dropped it (a Pi
 * session file deleted, a Claude Code project folder cleaned up).
 */
import {
  InconclusiveReason,
  MAX_TRIAGE_DISMISSALS,
  WORKER_REFUSED_MARK,
  citedRequestWords,
  isRefused,
  observationTriageWords,
  outdatedFactLine,
  type IntentKind,
  type Observation,
} from "@bit/contracts";
import { neutraliseTag } from "@bit/prompts";
import { Effect, Schema } from "effect";
import { Tool } from "effect/ai";

import { oneLine } from "../harness/agentHarness";
import type { HarnessResolver } from "../harness/resolver";
import {
  definitionOfWorker,
  type AttemptRow,
  type ObservationStore,
} from "../persistence/store";
import {
  handOffAskedAt,
  type AttemptCompactions,
} from "../persistence/compactionStore";
import { TargetStores, withTargetStore } from "../persistence/targetStores";
import {
  attemptPill,
  contestedLines,
  lateDismissalLine,
  pillText,
  countedOutcome,
  positiveVerdictVoided,
  refusalLine,
  refusedWorkerOf,
  renderTranscript,
  unendedOutcomes,
} from "../run/workerChain";
import {
  attemptPart,
  sessionSiblings,
  sliceAttemptOf,
} from "../run/sessionSlices";
import { inBrackets } from "../run/sentences";
import { McpInvocation } from "./invocation";

/**
 * An observation's triage state and its citations, one line each, as `read_observation` and
 * `read_attempt` give them (findings loop F4). Nothing for an observation that has neither.
 * Request ids and a "why not replayed" are the worker's text: bit's tag is made inert.
 */
export const evidenceLines = (
  observation: Pick<Observation, "triage" | "requests" | "workerRefused">,
): {
  readonly triage?: string;
  readonly cited_requests?: string;
  readonly worker_refused?: string;
} => ({
  // It is still what was seen, and answers nothing (round workerfb1).
  ...(observation.workerRefused === true
    ? { worker_refused: WORKER_REFUSED_MARK }
    : {}),
  ...(observation.triage === undefined
    ? {}
    : { triage: observationTriageWords(observation.triage) }),
  ...(observation.requests === undefined || observation.requests.length === 0
    ? {}
    : {
        cited_requests: neutraliseTag(
          observation.requests.map(citedRequestWords).join("; "),
        ),
      }),
});

/** What a refused attempt's readers are told of it: that its no is no answer, and why. */
export const refusedOf = (
  row: Pick<AttemptRow, "id" | "chain_index" | "checked">,
): { readonly refused?: string } => {
  const refused = refusedWorkerOf(row);
  return refused === null ? {} : { refused: refusalLine(refused) };
};

/** A read of attempts this server declined. */
export class AttemptReadRefused extends Schema.TaggedError<AttemptReadRefused>()(
  "AttemptReadRefused",
  {
    reason: Schema.Literals([
      "unauthorized",
      "not_yours",
      "unknown_attempt",
      "unavailable",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** One attempt, as these tools list it. */
export const AttemptWire = Schema.Struct({
  attempt_id: Schema.String,
  /** Its place among the intent's attempts, from 1. */
  number: Schema.Int,
  intent_id: Schema.String,
  status: Schema.String,
  /** The chain worker it ran as, from 1, or null outside a chain. */
  worker_number: Schema.NullOr(Schema.Int),
  /** What ran: harness › model › thinking. */
  worker: Schema.String,
  /** The worker definition it ran as: `worker` or a `worker-…` (slice 5b, fix 1). */
  definition: Schema.String,
  started_at: Schema.String,
  ended_at: Schema.NullOr(Schema.String),
  /**
   * Its own result: its worker's verdict, else what its observations came to, or null when
   * it recorded nothing. A Positive verdict whose positive was dismissed does not stand
   * (findings loop F4): the result is then what is left — usually null — and
   * `positives_dismissed` says why.
   */
  result: Schema.NullOr(Schema.String),
  /**
   * Its worker's model refused part of the test (round workerfb1): what was refused, and that
   * what it did not find is no answer. Its result is then null, unless a positive stands.
   * Absent for any other attempt.
   */
  refused: Schema.optional(Schema.String),
  observation_count: Schema.Int,
  /**
   * The positives it recorded that were dismissed **afterwards**, by a re-triage or by the
   * operator, one line each: who dismissed it and why (F4 review 1, L1). They do not count,
   * whatever the attempt's own summary or `ended_by_worker.verdict` still says. Absent when
   * none was. (A dismissal in the call itself was that worker's failed tool result;
   * `read_attempt` lists those too, under `triage_dismissals`.)
   */
  positives_dismissed: Schema.optional(Schema.Array(Schema.String)),
  /** The positives bit could not check and gave up on (round yolo1), one line each. */
  positives_unchecked: Schema.optional(Schema.Array(Schema.String)),
  /**
   * The observations it recorded that its worker's own result check **contests** (F5
   * review 1, L8 / M3; here since F5 review 2, L4), one line each: which observation, who
   * dismissed the result over a request it cites, and why. They are not dismissed — each
   * still stands and still counts — and are to be checked before they are built on.
   * Absent when none is.
   */
  observations_contested: Schema.optional(Schema.Array(Schema.String)),
  handoff_summary: Schema.NullOr(Schema.String),
  /** Why there is no handoff summary, when there is none. */
  handoff_note: Schema.NullOr(Schema.String),
  stopped_by_operator: Schema.Boolean,
  /**
   * Who stopped it (slice 6c, goal port B1): `operator`, `planner` — a round's main agent,
   * with `stop_attempt` — `bit`, or null. A planner's stop shows its two-word reason here
   * and never its message, which was that worker's alone. `bit` is the attempt bit ended
   * itself, with `stop_reason` `compactions` (PC fix 1, PC-4): its session had compacted
   * again after bit asked it to hand off, so bit wound that one attempt down and the next
   * worker started — nobody stopped it, and the goal was not winding down.
   */
  stopped_by: Schema.NullOr(Schema.Literals(["operator", "planner", "bit"])),
  stop_reason: Schema.NullOr(Schema.String),
  failure: Schema.NullOr(Schema.String),
  resumed_from: Schema.NullOr(Schema.String),
  /**
   * The attempt whose harness session this one reopened (bug-forge C4): it continues that
   * attempt in the same session, so its worker remembers that attempt's work. Absent when it
   * opened a session of its own.
   */
  continues_attempt: Schema.optional(
    Schema.Struct({
      attempt_id: Schema.String,
      number: Schema.Int,
      note: Schema.String,
    }),
  ),
  /**
   * Why a reopen it tried fell back to a fresh session (bug-forge C4): it started from the
   * handoff summary instead. Absent when it did not.
   */
  started_fresh: Schema.optional(Schema.String),
  /**
   * The attempt's own working folder, `<workspace>/attempts/<attempt-id>/` (thin briefing 5):
   * where its worker's files are. Null for an attempt made before migration `0018`, which ran
   * in the target's folder. A path, not a move (decision D7): the planner and goal agent read
   * it with their own file tools; nothing of the worker's is copied into their folders.
   */
  folder: Schema.NullOr(Schema.String),
  /**
   * The tool calls it had in flight when it was force-stopped or the server stopped under it
   * (bug-forge B fix 1): whether any took effect is unknown. Absent when there were none.
   */
  uncertain_calls: Schema.optional(Schema.Array(Schema.String)),
  /**
   * How its worker ended it with end_attempt (bug-forge C3): the verdict (null for an end
   * without one while the goal wound down), the reason and the handoff summary. Absent when
   * it did not call it.
   */
  ended_by_worker: Schema.optional(
    Schema.Struct({
      verdict: Schema.NullOr(Schema.String),
      /**
       * Why an inconclusive verdict is inconclusive (findings loop F1): one of the fixed
       * reasons. Absent for any other end, and for one made before reasons existed.
       */
      inconclusive_reason: Schema.optionalKey(InconclusiveReason),
      /**
       * The constraint an end `constraint_prohibited` named (surface tree ST3b-2); absent
       * for any other end. read_constraints lists it while it is approved.
       */
      constraint_id: Schema.optionalKey(Schema.String),
      /**
       * A fact check's end that disagreed with an earlier version of its fact (surface tree
       * ST4 fix 1): the operator changed the fact while it ran, so it is not marked. Absent
       * for any other end.
       */
      fact_changed_since: Schema.optionalKey(Schema.String),
      reason: Schema.String,
      handoff_summary: Schema.NullOr(Schema.String),
      at: Schema.String,
    }),
  ),
  /**
   * Its session's compactions (findings loop PC): how many times its harness compacted the
   * conversation while it ran as this attempt, and the two goal settings it was started
   * under — whether bit re-sent its state after each one, and after how many it was asked
   * to hand off. Both settings are null for an attempt started before them. `worker` names
   * the harness and model it ran on.
   */
  compaction: Schema.Struct({
    count: Schema.Int,
    state_resent: Schema.NullOr(Schema.Boolean),
    hand_off_after: Schema.NullOr(Schema.Int),
    /**
     * Since when it has been asked to hand off: the compaction bit first asked at, said
     * once its session has taken a request — not when the count reached that number (PC
     * fix 1, n1; fix 2, R2-9); absent before.
     */
    hand_off_asked_at: Schema.optionalKey(Schema.String),
  }),
});
export type AttemptWire = typeof AttemptWire.Type;

/** An attempt's compaction part, as `read_attempt`, `list_attempts` and `read_graph` give it. */
export const attemptCompactionWire = (
  row: Pick<AttemptRow, "compaction_resend" | "compaction_handoff_after">,
  compactions: AttemptCompactions | undefined,
): AttemptWire["compaction"] => {
  const after = row.compaction_handoff_after;
  const askedAt = handOffAskedAt(compactions, after);
  return {
    count: compactions?.count ?? 0,
    state_resent:
      row.compaction_resend === null ? null : row.compaction_resend === 1,
    hand_off_after: after,
    ...(askedAt === undefined
      ? {}
      : { hand_off_asked_at: new Date(askedAt).toISOString() }),
  };
};

/**
 * bit ended this attempt for its own compactions (findings loop PC): the one stop that is
 * neither the operator's nor a planner's (PC fix 1, PC-4). Three things have to hold. It
 * was wound down for its compactions. It is **over** — one still running inside that
 * wind-down has not been stopped by anyone yet. And it did **not end with its worker's own
 * verdict** (PC fix 2, R2-7): a worker that settled its intent inside the wind-down ended
 * its attempt itself, and its verdict is what the attempt came to — bit ended only the one
 * that ended without a verdict, or that it stopped by force.
 */
export const endedForCompactions = (
  row: Pick<
    AttemptRow,
    "status" | "stopped_at" | "wind_down_at" | "wind_down_why" | "end_verdict"
  >,
): boolean =>
  row.stopped_at === null &&
  row.wind_down_at !== null &&
  row.wind_down_why === "compactions" &&
  row.status !== "running" &&
  row.end_verdict === null;

export const ListAttemptsOutcome = Schema.Struct({
  intent_id: Schema.String,
  question: Schema.String,
  attempts: Schema.Array(AttemptWire),
});

export const AttemptObservationWire = Schema.Struct({
  observation_id: Schema.String,
  tested_claim: Schema.String,
  outcome: Schema.String,
  /** Why an inconclusive outcome is inconclusive (findings loop F1); absent for none. */
  inconclusive_reason: Schema.optionalKey(InconclusiveReason),
  /**
   * What the worker observed, in the claim's terms, on one line (thin briefing 1). Null for
   * an observation recorded before `0022`.
   */
  result_line: Schema.NullOr(Schema.String),
  interpretation: Schema.String,
  conditions: Schema.String,
  /**
   * The assets it linked (goal port G1), tested first: each asset's id, identity and
   * relation. Empty for an observation recorded without links.
   */
  assets: Schema.Array(
    Schema.Struct({
      asset_id: Schema.String,
      identity: Schema.String,
      relation: Schema.Literals(["tested", "used"]),
    }),
  ),
  /** Where a positive's triage stands, in one line (findings loop F4); absent if untriaged. */
  triage: Schema.optionalKey(Schema.String),
  /** The stored proxy requests it cites, in one line; absent when it cites none. */
  cited_requests: Schema.optionalKey(Schema.String),
  /** Its worker's model refused part of the test: it counts for no answer. Absent otherwise. */
  worker_refused: Schema.optionalKey(Schema.String),
});

export const ReadAttemptOutcome = Schema.Struct({
  attempt: AttemptWire,
  question: Schema.String,
  observations: Schema.Array(AttemptObservationWire),
  /**
   * The positives of this attempt the triager dismissed (findings loop F4), oldest first,
   * one line each: the claim, the reason and the requests it cited. They are not
   * observations — nothing of them counts — and they are listed nowhere else. Empty when
   * none was dismissed.
   */
  triage_dismissals: Schema.Array(Schema.String),
  /**
   * The steers it received: when, and — for the main agent whose steers they were — what
   * they said. A worker reads no steer's words (goal port P5).
   */
  steers: Schema.Array(
    Schema.Struct({
      message: Schema.optional(Schema.String),
      delivered_at: Schema.String,
    }),
  ),
  /**
   * Messages goal-agent sessions delivered into it (slice 6a). A worker sees only that one
   * arrived, as with steers; the goal agent and a main agent read the text, neutralised.
   */
  goal_messages: Schema.Array(
    Schema.Struct({
      message: Schema.optional(Schema.String),
      delivered_at: Schema.String,
      critical: Schema.Boolean,
    }),
  ),
  /** The transcript as bit could read it, newest part kept. Empty when it could not. */
  transcript: Schema.String,
  /** Why there is no transcript, when there is none. */
  transcript_note: Schema.NullOr(Schema.String),
});

export const LIST_ATTEMPTS_DESCRIPTION = [
  "List every attempt of the intent you are working, oldest first: each one's status,",
  "the worker that ran it, its handoff summary, its result, how many observations it",
  "recorded and its folder (where its worker's files are; null for an old attempt).",
  "An attempt its worker ended Inconclusive names why in ended_by_worker.inconclusive_reason.",
  "A positive that was dismissed after it was recorded is named in positives_dismissed, with",
  "the reason: it does not count, and the attempt's result is then not positive whatever",
  "its own summary says.",
  "An observation that the result check of its own worker contests is named in",
  "observations_contested, with the reason: it still stands, and is to be checked before",
  "you build on it.",
  "Read-only. Only your own intent's attempts are listed.",
].join("\n");

export const READ_ATTEMPT_DESCRIPTION = [
  "Read one attempt in detail: its status, worker, handoff summary, observations (an",
  "inconclusive one with its inconclusive_reason), how its worker ended it (an",
  "Inconclusive end with its inconclusive_reason), the",
  "steers it received, its folder — the absolute path of the folder its worker worked",
  "in, null for an old attempt — and its transcript as far as bit can read it (if the",
  "transcript is gone from disk this says so). Read-only. bit's own messages in the transcript are",
  "named, not quoted, and a worker sees when a steer came but not what it said: those",
  "words were for that worker alone.",
  "",
  "A worker may read the attempts of its own intent; a planner main agent or the goal",
  "agent the attempts of its own goal. Any other attempt is refused with reason",
  "'not_yours'.",
].join("\n");

export const ListAttempts = Tool.make("list_attempts", {
  description: LIST_ATTEMPTS_DESCRIPTION,
  parameters: Tool.EmptyParams,
  success: ListAttemptsOutcome,
  failure: AttemptReadRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

export const ReadAttemptArgs = Schema.Struct({
  attempt_id: Schema.NonEmptyString.annotate({
    description: "The attempt's id, as list_attempts or the briefing gives it.",
  }),
});

export const ReadAttempt = Tool.make("read_attempt", {
  description: READ_ATTEMPT_DESCRIPTION,
  parameters: ReadAttemptArgs,
  success: ReadAttemptOutcome,
  failure: AttemptReadRefused,
  failureMode: "return",
}).addDependency(McpInvocation);

/** The conditions an observation was tested under, in one line. */
export const observationConditions = (observation: Observation): string =>
  observation._tag === "caseBased"
    ? observation.setup
    : [
        observation.conditions.endpoint,
        observation.conditions.account,
        observation.conditions.clientIdentity,
        observation.conditions.method,
      ]
        .filter((part) => part.trim() !== "")
        .join(" · ");

/** A claim of an attempt that triage dismissed, as much of it as an attempt's line needs. */
export interface DismissedClaim {
  readonly attemptId: string;
  /** Null for a claim dismissed in its own call: it never became an observation. */
  readonly observationId: string | null;
  readonly testedClaim: string;
  readonly reason: string | null;
  readonly decidedBy: "triager" | "operator" | null;
  /** A result the attempt ended with (findings loop F5), not a positive it recorded. */
  readonly subject?: "observation" | "result" | undefined;
  /** Set when bit gave up checking it (round yolo1) rather than anybody dismissing it. */
  readonly uncheckedAt?: number | null | undefined;
}

/** Whether a claim is one of those an attempt's line needs: it counts for nothing. */
export const isVoidClaim = (claim: {
  readonly status: string;
  readonly uncheckedAt: number | null;
}): boolean => claim.status === "dismissed" || claim.uncheckedAt !== null;

const iso = (at: number | null): string | null =>
  at === null ? null : new Date(at).toISOString();

const resultOf = (outcomes: readonly string[]): string | null =>
  outcomes.length === 0
    ? null
    : outcomes.includes("positive")
      ? "positive"
      : outcomes.includes("inconclusive")
        ? "inconclusive"
        : "negative";

export const attemptWire = (
  row: AttemptRow,
  number: number,
  observations: readonly Observation[],
  /** Its intent's attempts, oldest first: what numbers the attempt it continues (C4). */
  intentAttempts: readonly AttemptRow[] = [],
  /**
   * Its claims that triage dismissed (findings loop F4), oldest first: those dismissed
   * after they were recorded are listed, and any of them voids a Positive verdict that has
   * no positive left under it.
   */
  dismissed: readonly DismissedClaim[] = [],
  /**
   * Its intent's kind (F5 review 1, F1). On a fact check or a verification the attempt's
   * result is its end's alone: the observations it recorded are knowledge, and say nothing
   * of whether the statement was confirmed.
   */
  kind: IntentKind = "exploration",
  /** Its session's compactions (findings loop PC): how many, and when; none when absent. */
  compactions?: AttemptCompactions,
): AttemptWire => ({
  compaction: attemptCompactionWire(row, compactions),
  attempt_id: row.id,
  number,
  intent_id: row.intent_id,
  status: row.status,
  worker_number: row.chain_index === null ? null : row.chain_index + 1,
  worker: pillText(attemptPill(row)),
  definition: row.definition_id ?? definitionOfWorker(row.worker),
  started_at: new Date(row.started_at).toISOString(),
  ended_at: iso(row.ended_at),
  // Its worker's own verdict (bug-forge C3) when it gave one; else what it recorded. A
  // Positive verdict whose positive triage took away is not one (F4 review 1, L1): the
  // chain does not count it (`chainRunOutcomes`), so a worker listing attempts is not told
  // it either.
  // A refused worker's no is no result (round workerfb1); a positive of it is.
  result: ((said: string | null) =>
    isRefused(row.checked) && said !== "positive" ? null : said)(
    ((recorded: string | null) =>
      positiveVerdictVoided({
        endVerdict: row.end_verdict,
        outcomes: observations.map(countedOutcome),
        dismissed: dismissed.length > 0,
        resultDismissed: dismissed.some(
          (each) => each.subject === "result" && each.observationId !== null,
        ),
        kind,
        endResult: row.end_result,
      })
        ? recorded
        : (row.end_verdict ?? recorded))(
      resultOf(unendedOutcomes(kind, observations.map(countedOutcome))),
    ),
  ),
  ...refusedOf(row),
  observation_count: observations.length,
  ...((lines) => (lines.length === 0 ? {} : { positives_dismissed: lines }))(
    dismissed
      .filter(
        (claim) => claim.observationId !== null && claim.uncheckedAt == null,
      )
      .map((claim) => neutraliseTag(lateDismissalLine(claim))),
  ),
  ...((lines) => (lines.length === 0 ? {} : { positives_unchecked: lines }))(
    dismissed
      .filter((claim) => claim.uncheckedAt != null)
      .map((claim) => neutraliseTag(lateDismissalLine(claim))),
  ),
  // Its observations its worker's result check contests (L4): the mark `read_attempt`
  // and `read_intent` carry on each observation's line, on the attempt's own row.
  ...((lines) =>
    lines.length === 0
      ? {}
      : { observations_contested: lines.map((line) => neutraliseTag(line)) })(
    contestedLines({
      attemptId: row.id,
      intentAttempts,
      observations,
      scope: "attempt",
      self: "this attempt",
    }),
  ),
  // Other agents' words, with bit's tag made inert (fix 1, M1).
  handoff_summary:
    row.handoff_summary === null ? null : neutraliseTag(row.handoff_summary),
  handoff_note:
    row.handoff_summary === null ? (row.handoff_reason ?? null) : null,
  stopped_by_operator: row.stopped_at !== null && row.stopped_by !== "planner",
  stopped_by:
    row.stopped_at === null
      ? endedForCompactions(row)
        ? "bit"
        : null
      : row.stopped_by === "planner"
        ? "planner"
        : "operator",
  stop_reason: endedForCompactions(row)
    ? "compactions"
    : row.stop_reason === null
      ? null
      : neutraliseTag(row.stop_reason),
  failure: row.failure === null ? null : neutraliseTag(row.failure),
  resumed_from: row.resumed_from,
  // It reopened that attempt's session (bug-forge C4): its worker remembers that work.
  ...(row.continues_attempt_id === null
    ? {}
    : (() => {
        const continued = intentAttempts.findIndex(
          (other) => other.id === row.continues_attempt_id,
        );
        const of = continued < 0 ? 0 : continued + 1;
        return {
          continues_attempt: {
            attempt_id: row.continues_attempt_id,
            number: of,
            note: `continues attempt ${of === 0 ? row.continues_attempt_id : String(of)} in the same harness session: its worker kept that attempt's conversation, and works as this attempt from its resume message on`,
          },
        };
      })()),
  ...(row.reopen_refused === null
    ? {}
    : {
        started_fresh: `the paused attempt's session could not be reopened ${inBrackets(neutraliseTag(row.reopen_refused))}, so this attempt started fresh from its handoff summary`,
      }),
  folder: row.folder,
  // Its own commands, with bit's tag made inert like every other agent-written field.
  ...(row.end_at === null
    ? {}
    : {
        ended_by_worker: {
          verdict: row.end_verdict,
          ...(row.end_inconclusive_reason === null
            ? {}
            : { inconclusive_reason: row.end_inconclusive_reason }),
          ...(row.end_constraint_id === null
            ? {}
            : { constraint_id: row.end_constraint_id }),
          ...(row.end_outdated_fact_id === null
            ? {}
            : {
                fact_changed_since: outdatedFactLine(row.end_outdated_fact_id),
              }),
          // The worker's own words, with bit's tag made inert.
          reason: neutraliseTag(row.end_reason ?? ""),
          handoff_summary:
            row.end_summary === null ? null : neutraliseTag(row.end_summary),
          at: new Date(row.end_at).toISOString(),
        },
      }),
  ...(row.uncertain_call === null
    ? {}
    : {
        uncertain_calls: row.uncertain_call
          .split("\n")
          .map((call) => neutraliseTag(call)),
      }),
});

/**
 * A steer as `read_attempt` shows it. A steer was the main agent's word to that worker, and
 * to it alone (goal port P5, slice 5b review 2's L3): a worker reads when one came, never
 * what it said — a GLM worker 2 read worker 1's steer and acted on it. The main agent, whose
 * steer it was, reads its words, neutralised.
 */
export const steerWire = (
  steer: { readonly message: string; readonly deliveredAt: number },
  reader: { readonly _tag: "intent" | "goal" },
):
  | { readonly delivered_at: string }
  | { readonly message: string; readonly delivered_at: string } =>
  reader._tag === "intent"
    ? { delivered_at: new Date(steer.deliveredAt).toISOString() }
    : {
        message: neutraliseTag(steer.message),
        delivered_at: new Date(steer.deliveredAt).toISOString(),
      };

const unavailable = (failure: { readonly message?: string }) =>
  new AttemptReadRefused({
    reason: "unavailable",
    detail: `the target's database could not be read: ${failure.message ?? "unknown"}; nothing was read`,
  });

/** Whose attempts the caller may read: one intent's, or one goal's. */
type ReadScope =
  | { readonly _tag: "intent"; readonly intentId: string }
  | { readonly _tag: "goal"; readonly goalId: string };

const readScope = Effect.fnUntraced(function* () {
  const caller = yield* McpInvocation;
  if (caller._tag === "attempt") {
    return {
      targetId: caller.targetId,
      scope: { _tag: "intent", intentId: caller.intentId } as ReadScope,
    };
  }
  if (
    caller._tag === "round" ||
    caller._tag === "goal" ||
    caller._tag === "butler"
  ) {
    // A main agent's, the goal agent's (slice 6a) or a round's butler's (surface tree
    // ST3b-1): its own goal's attempts.
    return {
      targetId: caller.targetId,
      scope: { _tag: "goal", goalId: caller.goalId } as ReadScope,
    };
  }
  return yield* new AttemptReadRefused({
    reason: "unauthorized",
    detail:
      "attempts are read by a worker (its own intent's), a planner round's main agent or butler, or the goal agent (its own goal's); nothing was read",
  });
});

/** An attempt's transcript, as far as the harness that ran it can give it. */
const transcriptOf = Effect.fnUntraced(function* (
  row: AttemptRow,
  resolver: HarnessResolver["Service"] | undefined,
  intentAttempts: readonly AttemptRow[] = [row],
) {
  if (row.harness_session_id === null)
    return {
      transcript: "",
      note: "this attempt never had a harness session, so there is no transcript",
    };
  if (resolver === undefined)
    return {
      transcript: "",
      note: "no harness runs on this server, so the transcript cannot be read",
    };
  const resolved = yield* Effect.result(
    resolver.resolve(row.harness_instance_id ?? undefined),
  );
  if (resolved._tag === "Failure")
    return {
      transcript: "",
      note: `the harness that ran it is not available here (${resolved.failure.message}), so its transcript cannot be read`,
    };
  const read = yield* Effect.result(
    Effect.timeout(
      // The whole session: a compaction must not drop where each part begins (C4 fix 1).
      resolved.success.harness.messages(row.harness_session_id, {
        wholeSession: true,
      }),
      "15 seconds",
    ),
  );
  if (read._tag === "Failure" || read.success.length === 0)
    return {
      transcript: "",
      note:
        read._tag === "Failure"
          ? `its transcript is gone or could not be read (${read.failure.message}); work from its handoff summary and observations`
          : "its transcript is gone from disk: the harness holds no messages for it; work from its handoff summary and observations",
    };
  // Its own part of a session several attempts worked in (bug-forge C4).
  const own = attemptPart(
    read.success,
    sliceAttemptOf(row),
    sessionSiblings(row, intentAttempts),
  );
  if (own.entries.length === 0)
    return {
      transcript: "",
      note:
        own.missing === "compacted"
          ? "the harness compacted the session after its part, and its transcript now starts at that compaction's summary, so this attempt's part is no longer in it; work from its handoff summary and observations"
          : own.missing === "never_reached"
            ? "it was to reopen an earlier attempt's session and its first message never reached it, so it has no part of that conversation; work from its record"
            : "its transcript holds nothing of it; work from its handoff summary and observations",
    };
  return {
    transcript: renderTranscript(own.entries, row),
    // A cut read (bug-forge E, C4 review 2 L1): its part starts at a compaction.
    note:
      own.partial === true
        ? "the harness's history before its last compaction could not be read, so this is only the part after it; work from its handoff summary and observations for the rest"
        : null,
  };
});

/** The two read handlers, over the caller's own scope. */
export const attemptReads = (
  stores: TargetStores["Service"],
  resolver: HarnessResolver["Service"] | undefined,
) => {
  const inScope = (
    store: ObservationStore["Service"],
    scope: ReadScope,
    row: AttemptRow,
  ) =>
    Effect.gen(function* () {
      if (scope._tag === "intent") return row.intent_id === scope.intentId;
      const intent = yield* store.intent(row.intent_id);
      return intent?.goalId === scope.goalId;
    });

  return {
    list_attempts: Effect.fn("list_attempts")(function* () {
      const { targetId, scope } = yield* readScope();
      if (scope._tag !== "intent") {
        return yield* new AttemptReadRefused({
          reason: "unauthorized",
          detail:
            "list_attempts lists a worker's own intent's attempts; read one attempt with read_attempt; nothing was read",
        });
      }
      return yield* withTargetStore(stores, targetId, (store) =>
        Effect.gen(function* () {
          const intent = yield* store.intent(scope.intentId);
          const rows = yield* store.attemptsForIntent(scope.intentId);
          const observations = yield* store.observationsForIntent(
            scope.intentId,
          );
          // What triage dismissed of each (findings loop F4): a dismissed positive is no
          // attempt's result (F4 review 1, L1).
          const dismissed = (yield* store.triagesForIntent(
            scope.intentId,
          )).filter(isVoidClaim);
          const compactions = yield* store.compactionsOfAttempts(
            rows.map((row) => row.id),
          );
          return {
            intent_id: scope.intentId,
            question: intent?.question ?? "",
            attempts: rows.map((row, index) =>
              attemptWire(
                row,
                index + 1,
                observations.filter(
                  (observation) => observation.provenance.attemptId === row.id,
                ),
                rows,
                dismissed.filter((claim) => claim.attemptId === row.id),
                intent?.kind,
                compactions.get(row.id),
              ),
            ),
          };
        }),
      ).pipe(
        Effect.catch((failure) =>
          failure instanceof AttemptReadRefused
            ? Effect.fail(failure)
            : Effect.fail(unavailable(failure as { message?: string })),
        ),
      );
    }),

    read_attempt: Effect.fn("read_attempt")(function* (input: {
      readonly attempt_id: string;
    }) {
      const { targetId, scope } = yield* readScope();
      const found = yield* withTargetStore(stores, targetId, (store) =>
        Effect.gen(function* () {
          const row = yield* store.loadAttempt(input.attempt_id, targetId);
          if (row === undefined) return undefined;
          if (!(yield* inScope(store, scope, row))) return "not_yours" as const;
          const intent = yield* store.intent(row.intent_id);
          const all = yield* store.attemptsForIntent(row.intent_id);
          const observations = (yield* store.observationsForIntent(
            row.intent_id,
          )).filter(
            (observation) => observation.provenance.attemptId === row.id,
          );
          const steers = (yield* store.attemptSteersForIntent(
            row.intent_id,
          )).filter((steer) => steer.attemptId === row.id);
          const goalMessages = (yield* store.attemptGoalMessagesForIntent(
            row.intent_id,
          )).filter((message) => message.attemptId === row.id);
          // What the triager dismissed of it (findings loop F4): records, not observations.
          // A claim closed beside its resent copy (round graphids) was dismissed by nobody.
          const dismissed = (yield* store.triagesForAttempt(row.id)).filter(
            (claim) => claim.status === "dismissed" && claim.decidedBy !== null,
          );
          const compactions = (yield* store.compactionsOfAttempts([
            row.id,
          ])).get(row.id);
          return {
            row,
            all,
            compactions,
            number: all.findIndex((candidate) => candidate.id === row.id) + 1,
            question: intent?.question ?? "",
            kind: intent?.kind,
            observations,
            steers,
            goalMessages,
            dismissed,
          };
        }),
      ).pipe(
        Effect.mapError((failure) =>
          unavailable(failure as { message?: string }),
        ),
      );
      if (found === undefined) {
        return yield* new AttemptReadRefused({
          reason: "unknown_attempt",
          detail: `no attempt ${input.attempt_id} is recorded in this target; list_attempts names the ones you can read`,
        });
      }
      if (found === "not_yours") {
        return yield* new AttemptReadRefused({
          reason: "not_yours",
          detail:
            scope._tag === "intent"
              ? `attempt ${input.attempt_id} belongs to another intent; a worker reads only its own intent's attempts, and nothing was read`
              : `attempt ${input.attempt_id} belongs to another goal; only this goal's attempts are read, and nothing was read`,
        });
      }
      const transcript = yield* transcriptOf(found.row, resolver, found.all);
      return {
        attempt: attemptWire(
          found.row,
          found.number,
          found.observations,
          found.all,
          found.dismissed,
          found.kind,
          found.compactions,
        ),
        question: found.question,
        observations: found.observations.map((observation) => ({
          observation_id: observation.observationId,
          tested_claim: neutraliseTag(observation.testedClaim),
          outcome: observation.outcome,
          ...(observation.inconclusiveReason === undefined
            ? {}
            : { inconclusive_reason: observation.inconclusiveReason }),
          result_line:
            observation.resultLine === null
              ? null
              : neutraliseTag(observation.resultLine),
          interpretation: neutraliseTag(observation.interpretation),
          conditions: neutraliseTag(observationConditions(observation)),
          assets: (observation.assets ?? []).map((link) => ({
            asset_id: link.assetId,
            identity: link.identity,
            relation: link.relation,
          })),
          ...evidenceLines(observation),
        })),
        triage_dismissals: found.dismissed.map((claim) =>
          neutraliseTag(
            `dismissed${claim.dismissal === null ? " after it was recorded" : ` (${String(claim.dismissal)} of ${String(MAX_TRIAGE_DISMISSALS)})`} by ${claim.decidedBy === "operator" ? "the operator" : "the triager"}: “${oneLine(claim.testedClaim, 300)}” — ${oneLine(claim.reason ?? "no reason recorded", 600)} [cited: ${claim.requests.map(citedRequestWords).join("; ")}]`,
          ),
        ),
        steers: found.steers.map((steer) => steerWire(steer, scope)),
        // A goal agent's message to that worker reads as a steer does (slice 6a on main's
        // rule, goal port P7): a worker learns one came, never what it said.
        goal_messages: found.goalMessages.map((message) => ({
          ...steerWire(message, scope),
          critical: message.critical,
        })),
        transcript: transcript.transcript,
        transcript_note: transcript.note,
      };
    }),
  };
};
