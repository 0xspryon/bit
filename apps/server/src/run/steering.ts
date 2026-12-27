/**
 * A steer from a planner round's main agent into a running worker attempt (goal-loop slice
 * 5a, decision 4): its input, its answer, its refusal, and the one service that delivers it.
 *
 * Its own module, apart from `run/supervisor.ts`, so the planner's MCP toolkit can name it
 * without importing the supervisor — which imports the control plane, which builds the MCP
 * endpoints: a cycle. The composition root hands the supervisor's `steer` over as
 * {@link WorkerSteering}.
 */
import { Context, Effect, Layer, Option, PubSub, Schema } from "effect";

import type { ConstraintChange } from "../persistence/constraintStore";
import type { FactChange } from "../persistence/factStore";
import type { PermissionChange } from "../persistence/permissionStore";

/** A steer into a running attempt (goal-loop slice 5a, decision 4). */
export interface AttemptSteerInput {
  readonly targetId: string;
  readonly goalId: string;
  readonly roundId: string;
  readonly attemptId: string;
  readonly message: string;
  /** Who sends it, for the record: the round's caller scope. */
  readonly callerScope: string;
  readonly operationId: string;
  /** Deterministic per steer (`derivedMessageId`), so a retry is not delivered twice. */
  readonly messageId: string;
}

/** A steer the harness took, and its record. */
export interface AttemptSteered {
  readonly attemptId: string;
  readonly intentId: string;
  readonly messageId: string;
  readonly deliveredAt: number;
  /** False when the harness had this message id already: nothing was sent again. */
  readonly delivered: boolean;
}

/**
 * Why a steer was not delivered, and nothing was recorded.
 *
 * - `not_running` — the attempt is not running in this process (settled, or never here).
 * - `other_goal` — the attempt belongs to another goal than the round's.
 * - `already_steered` — this round already steered that attempt.
 * - `not_delivered` — the harness refused it or could not be reached.
 */
export class AttemptSteerRefused extends Schema.TaggedError<AttemptSteerRefused>()(
  "AttemptSteerRefused",
  {
    reason: Schema.Literals([
      "not_running",
      "other_goal",
      "already_steered",
      "not_delivered",
      // An operation id that already named another request (slice 6a, fix 2, F1).
      "conflict",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** What delivers a steer: the run supervisor's `steer`, as the MCP endpoint is given it. */
export class WorkerSteering extends Context.Service<
  WorkerSteering,
  {
    readonly steer: (
      input: AttemptSteerInput,
    ) => Effect.Effect<AttemptSteered, AttemptSteerRefused>;
  }
>()("bit/run/WorkerSteering") {}

/**
 * A message from a goal-agent session into a running attempt of its own goal (goal-loop
 * slice 6a, `message_worker`): delivered preemptively with the attempt steer's mechanism,
 * then recorded with the session — never the other way round.
 */
export interface GoalWorkerMessageInput {
  readonly targetId: string;
  readonly goalId: string;
  readonly goalSessionId: string;
  readonly attemptId: string;
  readonly message: string;
  readonly why: string;
  /** The critical action the operator approved for it, or null for a message sent at once. */
  readonly actionId: string | null;
  /** Who sends it, for the record: the session's caller scope. */
  readonly callerScope: string;
  readonly operationId: string;
  /** Deterministic per message (`derivedMessageId`), so a retry is not delivered twice. */
  readonly messageId: string;
}

/** What delivers a goal agent's worker message: the run supervisor's `goalMessage`. */
export class GoalWorkerMessaging extends Context.Service<
  GoalWorkerMessaging,
  {
    readonly message: (
      input: GoalWorkerMessageInput,
    ) => Effect.Effect<AttemptSteered, AttemptSteerRefused>;
  }
>()("bit/run/GoalWorkerMessaging") {}

/** One attempt that just settled, as {@link AttemptSettlements} carries it. */
export interface AttemptSettled {
  readonly targetId: string;
  readonly attemptId: string;
  /** Its terminal status: `succeeded`, `failed`, `interrupted`, `uncertain`. */
  readonly status: string;
}

/**
 * Every attempt this process settles, as it settles (goal-loop slice 6a, fix 1): what lets
 * a pending critical action about a worker that is no longer running be withdrawn at once.
 * Its own service, not a call into `plan/`, for {@link WorkerSteering}'s reason: the
 * critical actions depend on the supervisor, so the supervisor cannot depend on them.
 */
export class AttemptSettlements extends Context.Service<
  AttemptSettlements,
  {
    readonly published: PubSub.PubSub<AttemptSettled>;
  }
>()("bit/run/AttemptSettlements") {
  static readonly layer: Layer.Layer<AttemptSettlements> = Layer.effect(
    AttemptSettlements,
    Effect.map(PubSub.unbounded<AttemptSettled>(), (published) =>
      AttemptSettlements.of({ published }),
    ),
  );
}

/** One `end_attempt` that just committed, as {@link AttemptEnds} carries it. */
export interface AttemptEndRecorded {
  readonly targetId: string;
  readonly attemptId: string;
}

/**
 * Every `end_attempt` this process commits, as it commits (bug-forge C3 fix 2, M1): what
 * tells the run supervisor a worker ended its attempt **wherever the call came from** — its
 * own loop, or a Claude Code sub-agent whose frames never reach the worker's narration. The
 * worker endpoint publishes after the row's transaction; the supervisor starts the grace on
 * it. Its own service, for {@link WorkerSteering}'s reason: the MCP tools must not import the
 * supervisor. Taken optionally by both sides — a suite without it falls back on the
 * narration and the row check on the worker's next tool call.
 */
export class AttemptEnds extends Context.Service<
  AttemptEnds,
  {
    readonly published: PubSub.PubSub<AttemptEndRecorded>;
  }
>()("bit/run/AttemptEnds") {
  static readonly layer: Layer.Layer<AttemptEnds> = Layer.effect(
    AttemptEnds,
    Effect.map(PubSub.unbounded<AttemptEndRecorded>(), (published) =>
      AttemptEnds.of({ published }),
    ),
  );
}

/* ── Triage (findings loop F4) ────────────────────────────────────────────── */

/** A running triage to cut short: the worker whose positive it checks is being stopped. */
export interface TriageCut {
  readonly targetId: string;
  readonly attemptId: string;
  /** Why, as the claim's row says it: "its goal was paused". */
  readonly why: string;
}

/**
 * Where the run supervisor says a worker is being wound down or stopped while a triager
 * may be checking a positive of its (findings loop F4): the triage service ends that
 * triager's session and records the positive as awaiting a check, so the worker's call
 * returns and the worker can wrap up. Its own service, for {@link WorkerSteering}'s reason:
 * the triage service drives the chain through the loop's signals, so the supervisor cannot
 * depend on it. Taken optionally by both sides.
 */
export class TriageCuts extends Context.Service<
  TriageCuts,
  {
    readonly published: PubSub.PubSub<TriageCut>;
  }
>()("bit/run/TriageCuts") {
  static readonly layer: Layer.Layer<TriageCuts> = Layer.effect(
    TriageCuts,
    Effect.map(PubSub.unbounded<TriageCut>(), (published) =>
      TriageCuts.of({ published }),
    ),
  );
}

/* ── The planner's stop (goal-loop slice 6c) ──────────────────────────────── */

/** A stop from a planner round's main agent on a running attempt of its own goal. */
export interface AttemptStopInput {
  readonly targetId: string;
  readonly goalId: string;
  readonly roundId: string;
  readonly attemptId: string;
  /** Two words: "Out of scope", "Premise disproven", "Looping". */
  readonly reason: string;
  /** The full message for the worker, delivered before the stop. */
  readonly message: string;
  readonly callerScope: string;
  readonly operationId: string;
  /** Deterministic per stop (`derivedMessageId`), so a retry does not stop twice. */
  readonly messageId: string;
}

/** A stop the supervisor made, and its record. */
export interface AttemptStopped {
  readonly attemptId: string;
  readonly intentId: string;
  readonly messageId: string;
  readonly stoppedAt: number;
  /** Whether the stop message reached the worker before it was stopped. */
  readonly messageDelivered: boolean;
  /** What the attempt settled as, once known: `interrupted`, or null if not yet seen. */
  readonly status: string | null;
}

/**
 * Why a stop was not made.
 *
 * - `not_running` — the attempt is not running in this process (settled, finishing, or
 *   still starting).
 * - `other_goal` — the attempt belongs to another goal than the round's.
 * - `already_stopped` — it was stopped already (this round stops an attempt at most once).
 * - `not_recorded` — the store could not record the stop; nothing was stopped.
 */
export class AttemptStopRefused extends Schema.TaggedError<AttemptStopRefused>()(
  "AttemptStopRefused",
  {
    reason: Schema.Literals([
      "not_running",
      "other_goal",
      "already_stopped",
      "not_recorded",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** What stops a stray worker: the run supervisor's `plannerStop`, as the MCP endpoint gets it. */
export class WorkerStopping extends Context.Service<
  WorkerStopping,
  {
    readonly stop: (
      input: AttemptStopInput,
    ) => Effect.Effect<AttemptStopped, AttemptStopRefused>;
  }
>()("bit/run/WorkerStopping") {}

/* ── The goal loop's signals (goal-loop slice 6c) ─────────────────────────── */

/**
 * Something the goal loop acts on, as it happens.
 *
 * - `roundStarted` / `roundEnded` — any round of a goal, however it started: a round
 *   running holds the loop's triggers, and the heartbeat re-arms from a round's end.
 * - `intentCompleted` — an intent reached an outcome: a round trigger.
 * - `runEnded` — a run that started has ended and its chain step let it go (its chain
 *   moved on, paused or ended): a dispatch check of every goal of its target (goal port W1).
 * - `placeFreed` — a start that never ran gave its place under the target's cap back (a stop
 *   during its start, or an operator's start that failed): a dispatch check of every goal of
 *   its target (goal port D1, W1 review L1).
 * - `intentOpened` — an intent became open (promotion, approval, reopen): a dispatch check.
 * - `goalChanged` — a goal's settings or status changed: re-arm and check; and drive its
 *   wind-down if one is in progress (slice 6d).
 * - `goalStarted` — the operator's first Start of a goal that had never run (bug-forge B):
 *   its first planner round opens at once, not at the heartbeat.
 * - `triageSettled` — a positive of the intent was checked, or decided by the operator
 *   (findings loop F4): an intent that claim held open has its chain step run again.
 */
export type LoopSignal =
  | {
      readonly _tag: "roundStarted" | "roundEnded";
      readonly targetId: string;
      readonly goalId: string;
      readonly roundId: string;
    }
  | {
      readonly _tag: "intentCompleted";
      readonly targetId: string;
      readonly goalId: string;
      readonly intentId: string;
      readonly outcome: string;
    }
  | {
      readonly _tag:
        "runEnded" | "placeFreed" | "intentOpened" | "triageSettled";
      readonly targetId: string;
      readonly goalId: string;
      readonly intentId: string;
    }
  | {
      readonly _tag: "goalChanged" | "goalStarted" | "yoloTurnedOn";
      readonly targetId: string;
      readonly goalId: string;
    };

/**
 * Where the supervisors, the planner's tools and the browser API announce what the goal loop
 * acts on. Its own service, for {@link AttemptSettlements}' reason: the loop depends on both
 * supervisors, so neither may depend on it. Every publisher takes it optionally — a suite that
 * runs no loop builds none.
 */
export class LoopSignals extends Context.Service<
  LoopSignals,
  {
    readonly published: PubSub.PubSub<LoopSignal>;
  }
>()("bit/run/LoopSignals") {
  static readonly layer: Layer.Layer<LoopSignals> = Layer.effect(
    LoopSignals,
    Effect.map(PubSub.unbounded<LoopSignal>(), (published) =>
      LoopSignals.of({ published }),
    ),
  );
}

/** Publishes one signal when the process has a loop to hear it; nothing otherwise. */
export const announce = (
  signals: Option.Option<LoopSignals["Service"]>,
  signal: LoopSignal,
): Effect.Effect<void> =>
  Option.isSome(signals)
    ? Effect.asVoid(PubSub.publish(signals.value.published, signal))
    : Effect.void;

/* ── Constraint notices (surface tree ST3b-2) ─────────────────────────────── */

/**
 * Where a committed constraint change is told to the workers it reaches (surface tree
 * ST3b-2): an approval, an edit, a move or a retirement answers which running attempts to
 * tell and what (`ConstraintChange.notices`), and the store tells nobody. The run supervisor
 * sends each one a `constraints-changed` message with the steer's mechanism — preemptive, so
 * it lands at the worker's next step. Its own service, for {@link WorkerSteering}'s reason:
 * the MCP tools and the HTTP routes must not import the supervisor.
 *
 * Best effort, and said so: an attempt that is not running in this process, or whose
 * harness does not take the message, is skipped with a log line. What covers a lost notice
 * is the attempt's own state — the message after its next compaction, a reopened session's
 * first message, and the next round's butler, which checks every running worker against
 * every approved constraint.
 */
export class ConstraintNotices extends Context.Service<
  ConstraintNotices,
  {
    /** Tells every running attempt the change names; answers how many took the message. */
    readonly tell: (
      targetId: string,
      change: ConstraintChange,
    ) => Effect.Effect<number>;
  }
>()("bit/run/ConstraintNotices") {}

/**
 * Where a committed fact change the MCP side made is told to the workers it reaches (surface
 * tree ST4): today one write, the facts a node holds following its endpoint to the gRPC
 * method it turned out to be, as {@link ConstraintNotices} carries its rules. The operator's
 * own fact writes are told by the HTTP routes, which hold the supervisor already.
 */
export class FactNotices extends Context.Service<
  FactNotices,
  {
    /** Tells every running attempt the change names; answers how many took the message. */
    readonly tell: (
      targetId: string,
      change: FactChange,
    ) => Effect.Effect<number>;
  }
>()("bit/run/FactNotices") {}

/**
 * Where an option the goal agent set is told to the workers it reaches (round contexts4), as
 * {@link FactNotices} carries a fact that moved. The operator's own is told by its route.
 */
export class PermissionNotices extends Context.Service<
  PermissionNotices,
  {
    /** Tells every running attempt the change names; answers how many took the message. */
    readonly tell: (
      targetId: string,
      change: PermissionChange,
    ) => Effect.Effect<number>;
  }
>()("bit/run/PermissionNotices") {}
