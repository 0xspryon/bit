/**
 * Critical actions (goal-loop slice 6a, A9 H2): what a goal-agent session must have the
 * operator's yes for, **enforced here rather than in a prompt**.
 *
 * Two kinds:
 *
 * - **A critical message** (`message_worker` with `critical: true`): nothing reaches the
 *   worker until the operator chooses Approve once in the session's dock. Read-only instead,
 *   Deny, the operator's own words, a dismissal, the session ending, the attempt no longer
 *   running, or a restart send nothing. An approval covers that one message: it is the row's
 *   message, delivered once, and the next critical message is a new row that asks again.
 * - **A stop request** (`request_worker_stop`): only the operator stops a worker, so every
 *   request asks. Stop worker stops it exactly as Stop worker… does, recorded as "stopped by
 *   the operator at the goal agent's request (action <id>)"; the agent's reason stays on
 *   the action, for the operator. Anything else stops nothing.
 *
 * ## The rule every path keeps (fix 2)
 *
 * **An approval covers one message, delivered at most once, and the record says what
 * happened.** Three structures carry it, rather than a check in each path:
 *
 * - **One claim per action.** Approve once and Stop worker do harness work before the row
 *   can say what came of it, so they first claim the pending row (`approving`, `stopping`)
 *   and only that claim settles it afterwards. A denial, a dismissal and every withdrawal —
 *   End session, the goal ending, the attempt settling, the startup sweep — settle only a
 *   pending row nobody claimed (`goalSessionStore.ts`). A path that loses does nothing and
 *   says so; a claimer whose settling finds its claim gone is a defect, surfaced.
 * - **One permit per action**, held by every answer, dismissal and withdrawal, all of which
 *   go through this service: within this process they run one at a time, so the claim is
 *   the guarantee and the permit keeps the losers' answers plain.
 * - **One receipt per operation id, across both tables**, under one lock per operation id:
 *   a request is the same request only if every field — the `critical` flag included — is
 *   the same, so a critical message cannot also be sent at once under its operation id, nor
 *   the other way round ({@link GoalCriticalActions.messageNow}).
 *
 * ## Why the answer is a message, not the tool's result
 *
 * The tool answers at once that the operator was asked and nothing was done yet; the
 * operator's choice reaches the session afterwards as a bit-only message
 * (`critical-action-answer`, whose shape keeps the agent's own text from passing for bit's
 * or the operator's). A tool call cannot wait on a person: bit registers OpenCode's MCP
 * servers with a 60 s execution limit, and its own listener closes a connection idle for
 * 60 s. The pending row is durable, so the dock and Needs your attention survive a reload;
 * a restart withdraws it (its session is dormant and its tool call long answered), and the
 * session's resume note names it.
 *
 * ## The dock
 *
 * A session with several pending actions shows **the oldest one nobody claimed**, live and
 * after a reload alike: a new action is published to the dock only when it is that one, and
 * settling one publishes the next.
 */
import {
  QuestionRefused,
  goalIsOpen,
  type CriticalActionKind,
  type PendingQuestion,
  type QuestionAnswers,
  type QuestionSettled,
} from "@bit/contracts";
import { criticalActionAnswerMessage } from "@bit/prompts";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  PubSub,
  Schema,
  Semaphore,
} from "effect";

import { derivedMessageId } from "../harness/messageId";
import { newCriticalActionId } from "../persistence/identifier";
import type {
  CriticalActionClaim,
  StoredCriticalAction,
} from "../persistence/goalSessionStore";
import { callerScopeOf, type GoalCaller } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { RunNarrations } from "../run/narration";
import { RunSupervisor } from "../run/supervisor";
import {
  AttemptSettlements,
  AttemptSteerRefused,
  type AttemptSettled,
  type AttemptSteered,
  type GoalWorkerMessageInput,
} from "../run/steering";
import { GoalConversations } from "./goalConversation";
import {
  APPROVE_ONCE,
  CRITICAL_FIELD_KEY,
  DENY,
  DONT_STOP,
  READ_ONLY_INSTEAD,
  CUT_DELIVERED,
  CUT_UNCERTAIN_MESSAGE,
  CUT_UNCERTAIN_STOP,
  CUT_UNREADABLE,
  RESTART_WITHDRAWN_OUTCOME,
  STOP_WORKER,
  criticalActionQuestion,
  goalAgentStopReason,
  workerWords,
} from "./criticalQuestion";

/** Why a critical action could not be asked for. Nothing was recorded or asked. */
export class CriticalActionRefused extends Schema.TaggedError<CriticalActionRefused>()(
  "CriticalActionRefused",
  {
    reason: Schema.Literals([
      "unknown_attempt",
      "other_goal",
      "not_running",
      "session_not_held",
      "unavailable",
      "conflict",
      // The session or its goal has ended (fix 2): nothing is asked in either.
      "ended",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

export { goalAgentStopAction, goalAgentStopReason } from "./criticalQuestion";

/** What the startup sweep did with what a stopped server left pending (fix 2). */
export interface CriticalActionsSwept {
  /** Pending and unclaimed: withdrawn, nothing sent or stopped. */
  readonly withdrawn: readonly string[];
  /** Claimed by an Approve once or a Stop worker the stop cut: recorded as far as known. */
  readonly cut: readonly string[];
}

export class GoalCriticalActions extends Context.Service<
  GoalCriticalActions,
  {
    /**
     * Records a critical action the goal agent asks for, `pending`, and puts it in the
     * session's dock. Refused when the attempt is not one of its goal's, or is not running
     * in this process, or when its operation id already named another request in either
     * table. A retry of the same request answers the action it recorded.
     */
    readonly request: (input: {
      readonly caller: GoalCaller;
      readonly kind: CriticalActionKind;
      readonly attemptId: string;
      readonly message: string | null;
      readonly why: string;
      readonly operationId: string;
    }) => Effect.Effect<
      {
        readonly action: StoredCriticalAction;
        readonly replayed: boolean;
        readonly worker: string;
      },
      CriticalActionRefused
    >;
    /**
     * A message not marked critical, sent at once (fix 2, F1): the same receipt as
     * {@link request}, so an operation id that asked for a critical action never also sends
     * at once, and a retry of a message sent at once replays only if it is the same message.
     */
    readonly messageNow: (
      input: GoalWorkerMessageInput,
    ) => Effect.Effect<AttemptSteered, AttemptSteerRefused>;
    /** The oldest pending critical action of one session, as the dock's question. */
    readonly pendingQuestion: (input: {
      readonly targetId: string;
      readonly goalSessionId: string;
      readonly harnessSessionId: string;
    }) => Effect.Effect<PendingQuestion | undefined>;
    /** The operator's answer from the dock. */
    readonly answer: (input: {
      readonly targetId: string;
      readonly goalId: string;
      readonly goalSessionId?: string | undefined;
      readonly actionId: string;
      readonly answers: QuestionAnswers;
    }) => Effect.Effect<QuestionSettled, QuestionRefused>;
    /**
     * The goal ended (fix 1): every pending critical action of it is withdrawn — the docks
     * close and nothing is sent or stopped. Answers how many. Call it **after** the goal's
     * end is recorded, so nothing can be asked after it (fix 2).
     */
    readonly withdrawForGoal: (
      targetId: string,
      goalId: string,
    ) => Effect.Effect<number>;
    /**
     * The operator ended one session (fix 2, F2): its pending critical actions are
     * withdrawn, each under its permit and only if no Approve once or Stop worker claimed
     * it. Call it **after** the session's end is recorded. Answers how many.
     */
    readonly withdrawForSession: (
      targetId: string,
      goalSessionId: string,
      /** When the End began: only what was withdrawn since is counted (fix 4, L3). */
      since?: number,
    ) => Effect.Effect<number>;
    /**
     * The startup sweep's half (fix 2): what a stopped server left pending — requested, or
     * claimed, before this process started — is withdrawn, or recorded as far as it is known.
     */
    readonly sweep: (
      targetId: string,
      startedBefore: number,
    ) => Effect.Effect<CriticalActionsSwept>;
    /** Put away unanswered (Esc, ×): nothing is sent or stopped, and the agent is told. */
    readonly dismiss: (input: {
      readonly targetId: string;
      readonly goalId: string;
      readonly goalSessionId?: string | undefined;
      readonly actionId: string;
    }) => Effect.Effect<QuestionSettled, QuestionRefused>;
  }
>()("bit/plan/GoalCriticalActions") {
  static readonly layer: Layer.Layer<
    GoalCriticalActions,
    never,
    TargetStores | RunSupervisor | GoalConversations | RunNarrations
  > = Layer.effect(
    GoalCriticalActions,
    Effect.suspend(() => make()),
  );

  /**
   * A server with no agent harness: nothing runs, so no worker can be messaged or stopped
   * and no session holds a dock. Every answer is refused as settled.
   */
  static readonly unavailable: Layer.Layer<
    GoalCriticalActions,
    never,
    TargetStores
  > = Layer.effect(
    GoalCriticalActions,
    Effect.map(TargetStores, (stores) =>
      GoalCriticalActions.of({
        request: (input) =>
          Effect.fail(
            new CriticalActionRefused({
              reason: "not_running",
              detail: `attempt ${input.attemptId} is not running here: this server has no agent harness`,
            }),
          ),
        messageNow: (input) =>
          Effect.fail(
            new AttemptSteerRefused({
              reason: "not_running",
              detail: `attempt ${input.attemptId} is not running here: this server has no agent harness`,
            }),
          ),
        pendingQuestion: () => Effect.succeed(undefined),
        answer: (input) => Effect.fail(settledRefusal(input.actionId)),
        dismiss: (input) => Effect.fail(settledRefusal(input.actionId)),
        withdrawForGoal: () => Effect.succeed(0),
        withdrawForSession: () => Effect.succeed(0),
        // A harness-less process still settles what a process with one left pending. Nothing
        // here answers, so nothing needs a permit.
        sweep: (targetId, startedBefore) =>
          sweepPending({
            stores,
            targetId,
            startedBefore,
            around: (_actionId, body) => body,
            closed: () => Effect.void,
          }),
      }),
    ),
  );
}

const settledRefusal = (actionId: string, detail?: string): QuestionRefused =>
  new QuestionRefused({
    questionId: actionId,
    reason: "settled",
    detail:
      detail ??
      "This critical action is no longer waiting: it was answered, put away, or withdrawn when its session ended, its worker stopped running or the server restarted. Nothing more was done.",
  });

/**
 * One lock per key, reference-counted and dropped at zero: deleting an entry a waiter still
 * held would let a third caller make a fresh lock and run beside it.
 */
const keyedLocks = () => {
  const locks = new Map<
    string,
    { readonly lock: Semaphore.Semaphore; holders: number }
  >();
  return <A, E, R>(key: string, body: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const held = locks.get(key) ?? {
          lock: Semaphore.makeUnsafe(1),
          holders: 0,
        };
        held.holders += 1;
        locks.set(key, held);
        return held;
      }),
      (held) => Semaphore.withPermit(held.lock)(body),
      (held) =>
        Effect.sync(() => {
          held.holders -= 1;
          if (held.holders === 0) locks.delete(key);
        }),
    );
};

/**
 * How long an answer waits for its goal-agent session to be told before answering the
 * operator anyway (goal port P8, P7 review L1). A held Claude Code session queues bit's
 * answer in milliseconds and an idle one on Pi takes it as fast; only a hung harness runs
 * past this, and then the session is told in the background.
 */
const TELL_GRACE = "1 second";

const make = Effect.fnUntraced(function* () {
  const stores = yield* TargetStores;
  const supervisor = yield* RunSupervisor;
  const conversations = yield* GoalConversations;
  const narrations = yield* RunNarrations;
  /**
   * This service's own scope (fix 3, M1). An answer runs here, not in the request's fiber:
   * the HTTP handler interrupts that fiber when the browser goes away, and an Approve once
   * cut between its claim and its record left the message delivered, unrecorded and the
   * row claimed until a restart. The request only awaits the answer.
   */
  const serviceScope = yield* Effect.scope;
  const detached = <A, E>(body: Effect.Effect<A, E>) =>
    Effect.flatMap(Effect.forkIn(body, serviceScope), Fiber.join);

  /**
   * One permit per action, held by every answer, dismissal and withdrawal of it, so two of
   * them never run at once (fix 1). Not re-entrant: what runs under it calls the unlocked
   * helpers.
   */
  const withPermit = keyedLocks();
  /** One lock per caller scope and operation id: one receipt check at a time (fix 2, F1). */
  const withOperation = keyedLocks();

  const onStore = <A, E>(
    targetId: string,
    body: (
      store: Effect.Success<ReturnType<TargetStores["Service"]["open"]>>,
    ) => Effect.Effect<A, E>,
  ) => Effect.scoped(Effect.flatMap(stores.open(targetId), body));

  /** The worker's words and the intent's question, for the dock and the answers. */
  const placeOf = (targetId: string, action: StoredCriticalAction) =>
    onStore(targetId, (store) =>
      Effect.gen(function* () {
        const intent = yield* store.intent(action.intentId);
        const attempts = yield* store.attemptsForIntent(action.intentId);
        const at = attempts.findIndex((row) => row.id === action.attemptId);
        const row = attempts[at];
        return {
          intentQuestion: intent?.question ?? "",
          workerNumber:
            row?.chain_index === null || row === undefined
              ? null
              : row.chain_index + 1,
          attemptNumber: at < 0 ? null : at + 1,
        };
      }),
    ).pipe(
      Effect.orElseSucceed(() => ({
        intentQuestion: "",
        workerNumber: null,
        attemptNumber: null,
      })),
    );

  /**
   * The harness session the dock's frames name: the one held now, else the one its row
   * last recorded — a withdrawal after End session still closes the dock it drew.
   */
  const harnessSessionOf = (targetId: string, goalSessionId: string) => {
    const held = conversations.live(goalSessionId);
    return held !== undefined
      ? Effect.succeed<string | undefined>(held.sessionId)
      : onStore(targetId, (store) => store.goalSessionById(goalSessionId)).pipe(
          Effect.map((row) => row?.harnessSessionId),
          Effect.orElseSucceed(() => undefined),
        );
  };

  /** One session's oldest pending action nobody claimed: the one its dock shows. */
  const oldestOpen = (targetId: string, goalSessionId: string) =>
    onStore(targetId, (store) =>
      store.pendingCriticalActions({ goalSessionId }),
    ).pipe(
      Effect.map((pending) => pending.find((action) => action.claim === null)),
    );

  const questionOf = (action: StoredCriticalAction, harnessSessionId: string) =>
    Effect.map(placeOf(action.targetId, action), (place) =>
      criticalActionQuestion({ action, harnessSessionId, ...place }),
    );

  /** Publishes one frame about an action on its session's narration. */
  const narrate = (
    action: StoredCriticalAction,
    detail:
      | { readonly _tag: "asked"; readonly question: PendingQuestion }
      | {
          readonly _tag: "settled";
          readonly settled: "answered" | "dismissed" | "withdrawn";
        },
  ) =>
    Effect.gen(function* () {
      const harnessSessionId = yield* harnessSessionOf(
        action.targetId,
        action.goalSessionId,
      );
      if (harnessSessionId === undefined) return;
      yield* narrations.publish({
        targetId: action.targetId,
        subject: {
          _tag: "goal",
          goalId: action.goalId,
          goalSessionId: action.goalSessionId,
        },
        harnessSessionId,
        entry: {
          type: "bit.critical_action",
          sequence: undefined,
          at: Date.now(),
          outcome: undefined,
          detail:
            detail._tag === "asked"
              ? {
                  _tag: "question",
                  question: {
                    questionId: action.actionId,
                    fields: detail.question.fields,
                    askedAt: action.requestedAt,
                    callId: undefined,
                    tag: "critical",
                  },
                }
              : {
                  _tag: "questionSettled",
                  questionId: action.actionId,
                  settled: detail.settled,
                },
        },
      });
    });

  /** Puts the session's oldest open action in its dock, if it has one. */
  const askOldest = (targetId: string, goalSessionId: string) =>
    Effect.gen(function* () {
      const next = yield* oldestOpen(targetId, goalSessionId);
      if (next === undefined) return;
      const harnessSessionId = yield* harnessSessionOf(targetId, goalSessionId);
      if (harnessSessionId === undefined) return;
      const question = yield* questionOf(next, harnessSessionId);
      yield* narrate(next, { _tag: "asked", question });
    }).pipe(Effect.orElseSucceed(() => undefined));

  /** An action settled: its dock closes, and the session's next one, if any, docks. */
  const closed = (
    action: StoredCriticalAction,
    settled: "answered" | "dismissed" | "withdrawn",
  ) =>
    Effect.andThen(
      narrate(action, { _tag: "settled", settled }),
      askOldest(action.targetId, action.goalSessionId),
    );

  /** Records that bit's answer about an action reached its session (fix 4, L1). */
  const markToldNow = (action: StoredCriticalAction) =>
    onStore(action.targetId, (store) =>
      store.markCriticalActionsTold([action.actionId]),
    ).pipe(Effect.ignore);

  /**
   * Tells the session what came of its action: a bit-only message, queued — **only into a
   * session this process holds** (fix 1). A dormant or closed session is never reopened by
   * bit on its own: the answer is dropped, and the action's row (its state and outcome, and
   * the `intent.critical_action.settled` event) is the record of it.
   *
   * **Never holding the operator's answer for long** (goal port P8, P7 review L1): every
   * caller has already recorded the outcome and done the worker's part, so the answer waits
   * at most {@link TELL_GRACE} for the goal agent's harness. A Pi goal agent that hung held
   * an Approve for the whole control timeout (~30 s) although the worker had the message at
   * once. The send runs in this service's scope either way, bounded by its driver's control
   * timeout, and one still going after the grace is logged as told in the background and
   * logged again when it ends. "Told" keeps its meaning: it is marked when the session takes
   * the message (or when the message opened it), never when this returns, and a server that
   * stops before then leaves it untold, so the resume note names it.
   */
  const tell = (
    action: StoredCriticalAction,
    answer: Parameters<typeof tellNow>[1],
    markTold = true,
  ) =>
    Effect.gen(function* () {
      const started = Date.now();
      const telling = yield* Effect.forkIn(
        tellNow(action, answer, markTold),
        serviceScope,
      );
      const within = yield* Fiber.await(telling).pipe(
        Effect.timeoutOption(TELL_GRACE),
      );
      if (Option.isSome(within)) return;
      yield* Effect.logInfo(
        "a critical action's goal-agent session did not take bit's answer at once; the operator is answered and the session is told in the background",
        { actionId: action.actionId, goalSessionId: action.goalSessionId },
      );
      yield* Effect.forkIn(
        Effect.flatMap(Fiber.await(telling), () =>
          Effect.logInfo(
            "the background telling of a critical action's answer ended",
            {
              actionId: action.actionId,
              goalSessionId: action.goalSessionId,
              tookMs: Date.now() - started,
            },
          ),
        ),
        serviceScope,
      );
    });

  const tellNow = (
    action: StoredCriticalAction,
    answer:
      | {
          readonly outcome: "answered";
          readonly said: string;
          readonly operatorWords?: string | undefined;
        }
      | { readonly outcome: "withdrawn"; readonly because: string },
    /**
     * Whether a send that **opened** the session counts as told: the message is its opening
     * prompt, so no `taken` will name it. Not when the server itself is stopping (fix 4,
     * L1, live). A message delivered into an open session is marked told only when the
     * harness takes it into the conversation (slice 6b), whatever this says: a stopping
     * server that loses it from the queue never does.
     */
    markTold = true,
  ) =>
    conversations.live(action.goalSessionId) === undefined
      ? Effect.logInfo(
          "a critical action was settled while its goal-agent session is not held; the session is not reopened to be told, and the record holds the answer",
          { actionId: action.actionId, goalSessionId: action.goalSessionId },
        )
      : Effect.flatMap(placeOf(action.targetId, action), (place) =>
          conversations.send({
            targetId: action.targetId,
            goalId: action.goalId,
            goalSessionId: action.goalSessionId,
            // bit's own facts about the action, never the agent's words (fix 3, M2).
            text: criticalActionAnswerMessage({
              ...answer,
              actionId: action.actionId,
              about: {
                kind: action.kind,
                attemptId: action.attemptId,
                worker: workerWords(place),
              },
            }),
            urgency: "queued",
            bitMessage: true,
            // Told when the session takes it (slice 6b, 6a review 5): the resume note
            // names only what never reached the transcript.
            onTaken: markToldNow(action),
          }),
        ).pipe(
          // A send that opened the session carried this as its opening prompt.
          Effect.flatMap((accepted) =>
            accepted.conversation !== "continued" && markTold
              ? markToldNow(action)
              : Effect.void,
          ),
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "a critical action was settled and its goal-agent session could not be told; the record holds the answer",
              { actionId: action.actionId, cause },
            ),
          ),
        );

  const recordFailure = (actionId: string) => (failure: { message: string }) =>
    new QuestionRefused({
      questionId: actionId,
      reason: "harness_unreachable",
      detail: `the answer could not be recorded (${failure.message}); nothing more was done`,
    });

  /**
   * Settles a pending action **nobody claimed**: answers the row, or `undefined` when it was
   * not there to settle — answered, withdrawn, or claimed by an approval or a stop.
   */
  const settle = (
    action: StoredCriticalAction,
    state: "read_only" | "denied" | "dismissed" | "withdrawn",
    outcome: string | null,
  ) =>
    onStore(action.targetId, (store) =>
      store.settleCriticalAction({ actionId: action.actionId, state, outcome }),
    ).pipe(Effect.mapError(recordFailure(action.actionId)));

  /**
   * Settles the action this answer claimed. A row no longer under that claim is a defect —
   * no other path may settle a claimed row — so it is surfaced, never ignored (fix 2, F2).
   */
  const settleClaimed = (
    action: StoredCriticalAction,
    claim: CriticalActionClaim,
    state: "approved" | "withdrawn",
    outcome: string,
  ) =>
    onStore(action.targetId, (store) =>
      store.settleCriticalAction({
        actionId: action.actionId,
        state,
        outcome,
        claim,
      }),
    ).pipe(
      Effect.mapError(recordFailure(action.actionId)),
      Effect.flatMap((settled) =>
        settled !== undefined
          ? Effect.succeed(settled)
          : Effect.die(
              new Error(
                `critical action ${action.actionId} was claimed (${claim}) and acted on, but was no longer pending under that claim when its outcome "${outcome}" was to be recorded: another path settled a claimed row`,
              ),
            ),
      ),
    );

  /**
   * Withdraws one action under the caller's permit: answers it, or `undefined` when it lost —
   * it was answered, or an approval or a stop claimed it — and then does nothing else.
   */
  const withdrawHeld = (action: StoredCriticalAction, outcome: string) =>
    Effect.gen(function* () {
      const done = yield* settle(action, "withdrawn", outcome).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (done === undefined) {
        yield* Effect.logInfo(
          "a critical action was not withdrawn: it had been answered, or an approval or a stop is acting on it",
          { actionId: action.actionId, outcome },
        );
        return undefined;
      }
      yield* closed(done, "withdrawn");
      return done;
    });

  const withdrawOne = (action: StoredCriticalAction, outcome: string) =>
    withPermit(action.actionId, withdrawHeld(action, outcome));

  const conflict = (detail: string) =>
    new CriticalActionRefused({ reason: "conflict", detail });

  const describe = (action: StoredCriticalAction) =>
    `${action.kind === "stop" ? "a stop request" : "a critical message"} about attempt ${action.attemptId} (${action.actionId}, now ${action.state})`;

  const request: GoalCriticalActions["Service"]["request"] = Effect.fn(
    "GoalCriticalActions.request",
  )(function* (input) {
    const caller = input.caller;
    const unavailable = (failure: { readonly message: string }) =>
      new CriticalActionRefused({
        reason: "unavailable",
        detail: `the target's database could not be read (${failure.message}); nothing was asked`,
      });
    return yield* withOperation(
      `${caller.callerScope}\u0000${input.operationId}`,
      Effect.gen(function* () {
        /*
         * The receipt first, across both tables (fix 1 M1, fix 2 F1): a retry of the same
         * request answers the action it recorded, whatever has happened since; the same
         * operation id with another request — or one that sent a message at once — is a
         * conflict, and nothing new is asked.
         */
        const receipt = yield* onStore(caller.targetId, (store) =>
          store.operationReceipt(caller.callerScope, input.operationId),
        ).pipe(Effect.mapError(unavailable));
        if (receipt.message !== undefined) {
          return yield* conflict(
            `operation ${input.operationId} already sent a message to attempt ${receipt.message.attemptId} at once, as one not marked critical; the same operation id cannot also ask the operator, so nothing was asked. Use a new operation id for a new request.`,
          );
        }
        const prior = receipt.action;
        if (prior !== undefined) {
          if (
            prior.kind !== input.kind ||
            prior.attemptId !== input.attemptId ||
            prior.message !== input.message ||
            prior.why !== input.why
          ) {
            return yield* conflict(
              `operation ${input.operationId} was already used for another request (${describe(prior)}); nothing new was asked. Use a new operation id for a new request.`,
            );
          }
          const place = yield* placeOf(caller.targetId, prior);
          return { action: prior, replayed: true, worker: workerWords(place) };
        }
        const found = yield* onStore(caller.targetId, (store) =>
          Effect.gen(function* () {
            const row = yield* store.loadAttempt(
              input.attemptId,
              caller.targetId,
            );
            if (row === undefined) return undefined;
            const intent = yield* store.intent(row.intent_id);
            return { row, intent };
          }),
        ).pipe(Effect.mapError(unavailable));
        if (found === undefined) {
          return yield* new CriticalActionRefused({
            reason: "unknown_attempt",
            detail: `no attempt ${input.attemptId} is recorded in this target; list_attempts names this goal's attempts. Nothing was asked.`,
          });
        }
        if (found.intent?.goalId !== caller.goalId) {
          return yield* new CriticalActionRefused({
            reason: "other_goal",
            detail: `attempt ${input.attemptId} belongs to another goal; a goal agent acts only on its own goal's workers, and nothing was asked`,
          });
        }
        const running = yield* supervisor.running;
        if (
          !running.some((entry) => entry.attemptId === input.attemptId) ||
          found.row.status !== "running"
        ) {
          return yield* new CriticalActionRefused({
            reason: "not_running",
            detail: `attempt ${input.attemptId} is ${found.row.status === "running" ? "not running in this server process" : found.row.status}, so there is no worker to ${input.kind === "stop" ? "stop" : "message"}; nothing was asked`,
          });
        }
        const held = conversations.live(caller.goalSessionId);
        if (held === undefined) {
          return yield* new CriticalActionRefused({
            reason: "session_not_held",
            detail:
              "this goal-agent session is not held by the server, so the operator could not be asked in it; nothing was asked",
          });
        }
        const recorded = yield* onStore(caller.targetId, (store) =>
          store.requestCriticalAction({
            actionId: newCriticalActionId(),
            goalId: caller.goalId,
            targetId: caller.targetId,
            goalSessionId: caller.goalSessionId,
            kind: input.kind,
            attemptId: input.attemptId,
            intentId: found.row.intent_id,
            callerScope: caller.callerScope,
            operationId: input.operationId,
            message: input.message,
            why: input.why,
          }),
        ).pipe(
          Effect.mapError((failure) =>
            failure._tag === "GoalSessionWriteRefused" &&
            failure.reason === "conflict"
              ? conflict(failure.detail)
              : failure._tag === "GoalSessionWriteRefused" &&
                  (failure.reason === "session_ended" ||
                    failure.reason === "goal_ended")
                ? new CriticalActionRefused({
                    reason: "ended",
                    detail: failure.detail,
                  })
                : unavailable(failure),
          ),
        );
        const place = yield* placeOf(caller.targetId, recorded.action);
        if (!recorded.replayed && recorded.action.state === "pending") {
          // The dock shows the oldest open action (fix 2): a second one waits its turn.
          const oldest = yield* oldestOpen(
            caller.targetId,
            caller.goalSessionId,
          ).pipe(Effect.orElseSucceed(() => undefined));
          if (oldest?.actionId === recorded.action.actionId)
            yield* narrate(recorded.action, {
              _tag: "asked",
              question: criticalActionQuestion({
                action: recorded.action,
                harnessSessionId: held.sessionId,
                ...place,
              }),
            });
        }
        return { ...recorded, worker: workerWords(place) };
      }),
    );
  });

  const messageNow: GoalCriticalActions["Service"]["messageNow"] = Effect.fn(
    "GoalCriticalActions.messageNow",
  )(function* (input) {
    return yield* withOperation(
      `${input.callerScope}\u0000${input.operationId}`,
      Effect.gen(function* () {
        const receipt = yield* onStore(input.targetId, (store) =>
          store.operationReceipt(input.callerScope, input.operationId),
        ).pipe(
          Effect.mapError(
            (failure) =>
              new AttemptSteerRefused({
                reason: "not_delivered",
                detail: `the target's database could not be read (${failure.message}); nothing was sent`,
              }),
          ),
        );
        if (receipt.action !== undefined) {
          return yield* new AttemptSteerRefused({
            reason: "conflict",
            detail: `operation ${input.operationId} already asked the operator for ${describe(receipt.action)}; the same operation id cannot also send a message at once, so nothing was sent. Use a new operation id for a new request.`,
          });
        }
        const prior = receipt.message;
        if (prior !== undefined) {
          if (
            prior.attemptId !== input.attemptId ||
            prior.message !== input.message ||
            prior.why !== input.why
          ) {
            return yield* new AttemptSteerRefused({
              reason: "conflict",
              detail: `operation ${input.operationId} already sent another message, to attempt ${prior.attemptId}; nothing was sent. Use a new operation id for a new message.`,
            });
          }
          // The same message again: answered as it was, sent nothing.
          const row = yield* onStore(input.targetId, (store) =>
            store.loadAttempt(prior.attemptId, input.targetId),
          ).pipe(Effect.orElseSucceed(() => undefined));
          return {
            attemptId: prior.attemptId,
            intentId: row?.intent_id ?? "",
            messageId: prior.messageId,
            deliveredAt: prior.deliveredAt,
            delivered: false,
          } satisfies AttemptSteered;
        }
        return yield* supervisor.goalMessage(input);
      }),
    );
  });

  const pendingQuestion: GoalCriticalActions["Service"]["pendingQuestion"] = (
    input,
  ) =>
    Effect.gen(function* () {
      const first = yield* oldestOpen(input.targetId, input.goalSessionId);
      if (first === undefined) return undefined;
      return yield* questionOf(first, input.harnessSessionId);
    }).pipe(Effect.orElseSucceed(() => undefined));

  /**
   * The pending, unclaimed action, checked against the goal and session the request names.
   * Runs under the action's permit; an ended goal or session withdraws it here.
   */
  const pendingFor = (input: {
    readonly targetId: string;
    readonly goalId: string;
    readonly goalSessionId?: string | undefined;
    readonly actionId: string;
  }) =>
    Effect.gen(function* () {
      const action = yield* onStore(input.targetId, (store) =>
        store.criticalAction(input.actionId),
      ).pipe(
        Effect.mapError(
          (failure) =>
            new QuestionRefused({
              questionId: input.actionId,
              reason: "harness_unreachable",
              detail: `the critical action could not be read (${failure.message}); nothing was done`,
            }),
        ),
      );
      if (
        action === undefined ||
        action.goalId !== input.goalId ||
        action.targetId !== input.targetId ||
        (input.goalSessionId !== undefined &&
          action.goalSessionId !== input.goalSessionId)
      )
        return yield* settledRefusal(
          input.actionId,
          `no critical action ${input.actionId} is waiting in this goal-agent session; nothing was done`,
        );
      if (action.state !== "pending")
        return yield* settledRefusal(input.actionId);
      if (action.claim !== null)
        return yield* settledRefusal(
          input.actionId,
          `This critical action is already being acted on (${action.claim === "approving" ? "an Approve once is delivering it" : "a Stop worker is stopping the worker"}), so this answer did nothing.`,
        );
      // An ended goal or session acts on nothing (fix 1, fix 2): what its end did not
      // withdraw yet, this does.
      const place = yield* onStore(input.targetId, (store) =>
        Effect.all({
          goal: store.loadGoal(action.goalId),
          session: store.goalSessionById(action.goalSessionId),
        }),
      ).pipe(
        Effect.orElseSucceed(() => ({ goal: undefined, session: undefined })),
      );
      if (place.goal === undefined || !goalIsOpen(place.goal.status)) {
        yield* withdrawHeld(
          action,
          "withdrawn: the goal ended before the operator answered; nothing was sent or stopped",
        );
        return yield* settledRefusal(
          input.actionId,
          "This goal has ended, so its critical actions were withdrawn: nothing was sent or stopped.",
        );
      }
      if (place.session === undefined || place.session.endedAt !== null) {
        yield* withdrawHeld(action, SESSION_ENDED_OUTCOME);
        return yield* settledRefusal(
          input.actionId,
          "This goal-agent session has ended, so its critical actions were withdrawn: nothing was sent or stopped.",
        );
      }
      return action;
    });

  /** An attempt's status now, in its row's words. */
  const attemptStatus = (action: StoredCriticalAction) =>
    onStore(action.targetId, (store) =>
      store.loadAttempt(action.attemptId, action.targetId),
    ).pipe(
      Effect.map((row) => row?.status ?? "not found"),
      Effect.orElseSucceed(() => "unknown"),
    );

  /**
   * Withdraws every pending critical action about one attempt once it has settled (fix 1,
   * Q3): the dock closes, Needs your attention clears, and the session gets one bit line
   * saying nothing was sent or stopped. Under each action's permit, so an answer in flight
   * finishes first — and one that claimed the action keeps it.
   */
  const withdrawForAttempt = (settled: AttemptSettled) =>
    Effect.gen(function* () {
      const pending = yield* onStore(settled.targetId, (store) =>
        store.pendingCriticalActions({ targetId: settled.targetId }),
      ).pipe(Effect.orElseSucceed(() => []));
      for (const action of pending.filter(
        (candidate) => candidate.attemptId === settled.attemptId,
      )) {
        const done = yield* withdrawOne(
          action,
          `withdrawn: the worker's attempt settled (${settled.status}) before the operator answered; nothing was sent or stopped`,
        );
        if (done === undefined) continue;
        const place = yield* placeOf(action.targetId, action);
        yield* tell(action, {
          outcome: "withdrawn",
          because: `${workerWords(place)}'s attempt ended (${settled.status}) before the operator answered`,
        });
      }
    });

  // Listen for settled attempts for as long as this service lives.
  const hub = yield* Effect.serviceOption(AttemptSettlements);
  if (Option.isSome(hub)) {
    const subscription = yield* PubSub.subscribe(hub.value.published);
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.flatMap(PubSub.take(subscription), (settled) =>
          withdrawForAttempt(settled).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "pending critical actions of a settled attempt could not be withdrawn",
                { attemptId: settled.attemptId, cause },
              ),
            ),
          ),
        ),
      ),
    );
  }

  const withdrawAll = (
    targetId: string,
    filter: { readonly goalId: string } | { readonly goalSessionId: string },
    outcome: string,
  ) =>
    Effect.gen(function* () {
      const pending = yield* onStore(targetId, (store) =>
        store.pendingCriticalActions(filter),
      ).pipe(Effect.orElseSucceed(() => []));
      let withdrawn = 0;
      for (const action of pending) {
        const done = yield* withdrawOne(action, outcome);
        if (done !== undefined) withdrawn += 1;
      }
      return withdrawn;
    });

  const withdrawForGoal: GoalCriticalActions["Service"]["withdrawForGoal"] = (
    targetId,
    goalId,
  ) =>
    withdrawAll(
      targetId,
      { goalId },
      "withdrawn: the goal ended before the operator answered; nothing was sent or stopped",
    );

  /**
   * Answers how many of the session's actions its end withdrew (fix 3): counted from the
   * rows, so an action an Approve once withdrew itself — it found the session ended — is
   * counted too, and one an Approve already claimed is not.
   */
  const withdrawForSession: GoalCriticalActions["Service"]["withdrawForSession"] =
    (targetId, goalSessionId, since = 0) =>
      Effect.andThen(
        withdrawAll(targetId, { goalSessionId }, SESSION_ENDED_OUTCOME),
        onStore(targetId, (store) =>
          // Only what was withdrawn since this End began (fix 4, L3): a repeated End
          // withdrew nothing, whatever the session's history holds.
          store.criticalActionsSettledSince({
            goalSessionId,
            since: since - 1,
          }),
        ).pipe(
          Effect.map(
            (rows) =>
              rows.filter(
                (row) =>
                  row.state === "withdrawn" &&
                  row.outcome === SESSION_ENDED_OUTCOME,
              ).length,
          ),
          Effect.orElseSucceed(() => 0),
        ),
      );

  const sweep: GoalCriticalActions["Service"]["sweep"] = (
    targetId,
    startedBefore,
  ) =>
    sweepPending({
      stores,
      targetId,
      startedBefore,
      around: withPermit,
      closed,
    });

  /**
   * After a claim, the claim is never left behind (fix 3, M1): whatever ends the claimed
   * section — a delivery or stop that fails in a way that may have acted, a defect, the
   * service's own scope closing — a row still pending under the claim is settled approved,
   * with the outcome "uncertain" and the true reason, the dock closed and the agent told.
   */
  const keepClaimHonest = (
    claimed: StoredCriticalAction,
    kind: CriticalActionClaim,
    worker: string,
    body: Effect.Effect<QuestionSettled, QuestionRefused>,
  ): Effect.Effect<QuestionSettled, QuestionRefused> =>
    Effect.onExit(body, (exit) =>
      Exit.isSuccess(exit)
        ? Effect.void
        : Effect.gen(function* () {
            const why = Cause.hasInterruptsOnly(exit.cause)
              ? "the server stopped it before it finished"
              : `an error cut it short (${(Cause.pretty(exit.cause).split("\n")[0] ?? "").slice(0, 200)})`;
            const outcome =
              kind === "approving"
                ? `uncertain: the operator approved it, but bit could not confirm delivery — ${why}; it may have reached the worker`
                : `uncertain: the operator chose Stop worker, but bit could not confirm the stop — ${why}; the attempt's own record says how it ended`;
            const done = yield* onStore(claimed.targetId, (store) =>
              store.settleCriticalAction({
                actionId: claimed.actionId,
                state: "approved",
                outcome,
                claim: kind,
              }),
            ).pipe(Effect.orElseSucceed(() => undefined));
            if (done === undefined) return;
            yield* Effect.logWarning(
              "a claimed critical action did not finish; it is recorded as approved with an uncertain outcome",
              { actionId: claimed.actionId, outcome },
            );
            yield* closed(done, "answered");
            // A server stopping cannot tell in the background: its scope is closing. Told
            // inline then, as before, and never marked told (the queue may lose it).
            yield* (Cause.hasInterrupts(exit.cause) ? tellNow : tell)(
              done,
              {
                outcome: "answered",
                said:
                  kind === "approving"
                    ? `They chose Approve once, but bit could not confirm that your message reached ${worker}: ${why}. It may have; nothing records that it did. Do not send it again without asking.`
                    : `They chose Stop worker, but bit could not confirm that ${worker} was stopped: ${why}. Read its attempt before you rely on it.`,
              },
              !Cause.hasInterrupts(exit.cause),
            );
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logError(
                "a claimed critical action could not be settled after its answer was cut short",
                { actionId: claimed.actionId, cause },
              ),
            ),
          ),
    ).pipe(
      /*
       * A defect is logged with its cause, then answered as what the row now says (fix 4,
       * F1; slice 6b carry-over): if `onExit` above recorded the outcome uncertain, the
       * operator learns that. A row that does not read so — its settle failed, or it was
       * already settled otherwise — is not covered by the notice, so the defect is passed on
       * as before. An interruption is the server stopping, and is passed on too.
       */
      Effect.catchCause((cause) =>
        Cause.hasFails(cause) || Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.gen(function* () {
              yield* Effect.logError(
                "a claimed critical action's answer died; its row is read to say what happened",
                { actionId: claimed.actionId, cause },
              );
              const row = yield* onStore(claimed.targetId, (store) =>
                store.criticalAction(claimed.actionId),
              ).pipe(Effect.orElseSucceed(() => undefined));
              if (
                row?.state !== "approved" ||
                row.outcome?.startsWith("uncertain") !== true
              )
                return yield* Effect.failCause(cause);
              return {
                questionId: claimed.actionId,
                settled: "answered" as const,
                notice: uncertainNotice(kind, worker),
              };
            }),
      ),
    );

  const answer: GoalCriticalActions["Service"]["answer"] = Effect.fn(
    "GoalCriticalActions.answer",
  )(function* (input) {
    return yield* detached(
      withPermit(
        input.actionId,
        Effect.gen(function* () {
          const action = yield* pendingFor(input);
          const keys = Object.keys(input.answers);
          const given = (input.answers[CRITICAL_FIELD_KEY] ?? [])
            .map((value) => value.trim())
            .filter((value) => value !== "");
          if (
            keys.some((key) => key !== CRITICAL_FIELD_KEY) ||
            given.length !== 1
          ) {
            return yield* new QuestionRefused({
              questionId: input.actionId,
              reason: "invalid",
              detail:
                "A critical action takes one answer: one of its choices, or your own words.",
            });
          }
          const choice = given[0] ?? "";
          const place = yield* placeOf(action.targetId, action);
          const worker = workerWords(place);
          const answered = {
            questionId: input.actionId,
            settled: "answered" as const,
          };
          /** Lost to another path: nothing was done, and the operator is told so. */
          const lost = settledRefusal(input.actionId);

          if (action.kind === "stop") {
            if (choice !== STOP_WORKER) {
              const own = choice === DONT_STOP ? undefined : choice;
              const settled = yield* settle(
                action,
                "denied",
                own ?? "the operator chose not to stop it",
              );
              if (settled === undefined) return yield* lost;
              yield* closed(settled, "answered");
              yield* tell(action, {
                outcome: "answered",
                said: `They did not stop ${worker}: nothing was stopped, and it carries on.`,
                operatorWords: own,
              });
              return answered;
            }
            // Claim, then stop, then record under the claim (fix 2, F2), never leaving the
            // claim behind (fix 3, M1).
            const claimed = yield* claim(action, "stopping");
            if (claimed === undefined) return yield* lost;
            return yield* keepClaimHonest(
              claimed,
              "stopping",
              worker,
              Effect.gen(function* () {
                const stopped = yield* Effect.result(
                  supervisor.stop(
                    action.attemptId,
                    goalAgentStopReason(action.actionId),
                  ),
                );
                if (stopped._tag === "Failure") {
                  // The attempt's own state, not the supervisor's restart wording (fix 1).
                  const status = yield* attemptStatus(action);
                  const because = `the operator chose Stop worker, but ${worker} was no longer running (its attempt is ${status})`;
                  const done = yield* settleClaimed(
                    claimed,
                    "stopping",
                    "withdrawn",
                    `withdrawn: ${because}; nothing was stopped`,
                  );
                  yield* closed(done, "withdrawn");
                  yield* tell(action, { outcome: "withdrawn", because });
                  return yield* settledRefusal(
                    input.actionId,
                    `${worker} was no longer running (its attempt is ${status}), so nothing was stopped. The request was withdrawn.`,
                  );
                }
                // Whose stop the attempt records (fix 3): the first stop wins, so an operator's
                // own Stop worker that got there first is said as theirs.
                const recorded = yield* onStore(action.targetId, (store) =>
                  store.loadAttempt(action.attemptId, action.targetId),
                ).pipe(Effect.orElseSucceed(() => undefined));
                const ours =
                  recorded?.stop_reason ===
                  goalAgentStopReason(action.actionId);
                const already =
                  !ours &&
                  recorded?.stopped_at !== null &&
                  recorded?.stopped_at !== undefined;
                const done = yield* settleClaimed(
                  claimed,
                  "stopping",
                  "approved",
                  already
                    ? `already stopped by the operator (${stopped.success.status})`
                    : `stopped (${stopped.success.status})`,
                );
                yield* closed(done, "answered");
                yield* tell(action, {
                  outcome: "answered",
                  said: ours
                    ? `They chose Stop worker: ${worker} was stopped, and its attempt records it as stopped by the operator at your request. Its intent goes back to open; only the operator resumes it.`
                    : already
                      ? `They chose Stop worker, but they had already stopped ${worker} themselves, so it is stopped — recorded as their own stop, not at your request. Its intent goes back to open; only the operator resumes it.`
                      : `They chose Stop worker: ${worker} was stopped as it was finishing. Its intent goes back to open; only the operator resumes it.`,
                });
                return answered;
              }),
            );
          }

          // A message.
          if (choice === APPROVE_ONCE) {
            // Claim, then deliver, then record under the claim (fix 2, F2): no withdrawal
            // can settle the row while the message is on its way, and the claim is never
            // left behind (fix 3, M1).
            const claimed = yield* claim(action, "approving");
            if (claimed === undefined) return yield* lost;
            return yield* keepClaimHonest(
              claimed,
              "approving",
              worker,
              Effect.gen(function* () {
                const delivered = yield* Effect.result(
                  supervisor.goalMessage({
                    targetId: action.targetId,
                    goalId: action.goalId,
                    goalSessionId: action.goalSessionId,
                    attemptId: action.attemptId,
                    message: action.message ?? "",
                    why: action.why,
                    actionId: action.actionId,
                    callerScope: action.callerScope,
                    operationId: action.operationId,
                    messageId: derivedMessageId(
                      action.callerScope,
                      `${action.operationId}:${action.actionId}`,
                    ),
                  }),
                );
                if (
                  delivered._tag === "Failure" &&
                  (delivered.failure.reason === "not_running" ||
                    delivered.failure.reason === "other_goal")
                ) {
                  // Refused before anything was handed to the harness: nothing was sent.
                  const because = `the operator chose Approve once, but the message could not reach ${worker} (${delivered.failure.detail})`;
                  const done = yield* settleClaimed(
                    claimed,
                    "approving",
                    "withdrawn",
                    `withdrawn: ${because}; nothing was sent`,
                  );
                  yield* closed(done, "withdrawn");
                  yield* tell(action, { outcome: "withdrawn", because });
                  return yield* settledRefusal(
                    input.actionId,
                    `the message could not reach ${worker} (${delivered.failure.detail}). Nothing was sent, and the request was withdrawn.`,
                  );
                }
                if (delivered._tag === "Failure") {
                  // The harness answered with an error: it may have taken the message (fix 3).
                  const why = `the harness answered with an error (${delivered.failure.detail})`;
                  const done = yield* settleClaimed(
                    claimed,
                    "approving",
                    "approved",
                    `uncertain: the operator approved it, but bit could not confirm delivery — ${why}; it may have reached the worker`,
                  );
                  yield* closed(done, "answered");
                  yield* tell(action, {
                    outcome: "answered",
                    said: `They chose Approve once, but bit could not confirm that your message reached ${worker}: ${why}. It may have; nothing records that it did. Do not send it again without asking.`,
                  });
                  // Answered, with what the operator must know (fix 4, F1): the dock
                  // closes, and the chat keeps the notice above the box.
                  return {
                    questionId: input.actionId,
                    settled: "answered" as const,
                    notice: uncertainNotice("approving", worker),
                  };
                }
                const done = yield* settleClaimed(
                  claimed,
                  "approving",
                  "approved",
                  "delivered",
                );
                yield* closed(done, "answered");
                yield* tell(action, {
                  outcome: "answered",
                  said: `They chose Approve once: your message was delivered to ${worker} and recorded on its attempt with their approval. The approval covered that one message; a further critical message asks again.`,
                });
                return answered;
              }),
            );
          }
          const state = choice === READ_ONLY_INSTEAD ? "read_only" : "denied";
          const own =
            choice === READ_ONLY_INSTEAD || choice === DENY
              ? undefined
              : choice;
          const settled = yield* settle(
            action,
            state,
            state === "read_only"
              ? "the operator chose read-only instead"
              : (own ?? "the operator denied it"),
          );
          if (settled === undefined) return yield* lost;
          yield* closed(settled, "answered");
          yield* tell(action, {
            outcome: "answered",
            said:
              state === "read_only"
                ? `They chose Read-only instead: nothing was sent to ${worker}. You must not ask the worker for a write. Ask it for a read only, or tell the operator what reading alone can establish.`
                : `They did not approve it: nothing was sent to ${worker}. Tell them what you will do instead.`,
            operatorWords: own,
          });
          return answered;
        }),
      ),
    );
  });

  /** Claims the action for an answer that does harness work; `undefined` when it lost. */
  const claim = (action: StoredCriticalAction, kind: CriticalActionClaim) =>
    onStore(action.targetId, (store) =>
      store.claimCriticalAction(action.actionId, kind),
    ).pipe(Effect.mapError(recordFailure(action.actionId)));

  const dismiss: GoalCriticalActions["Service"]["dismiss"] = Effect.fn(
    "GoalCriticalActions.dismiss",
  )(function* (input) {
    // In the service's scope too, so a dismissal the browser leaves still tells the agent.
    return yield* detached(
      withPermit(
        input.actionId,
        Effect.gen(function* () {
          const action = yield* pendingFor(input);
          const settled = yield* settle(
            action,
            "dismissed",
            "put away without an answer",
          );
          if (settled === undefined)
            return yield* settledRefusal(input.actionId);
          yield* closed(settled, "dismissed");
          const place = yield* placeOf(action.targetId, action);
          yield* tell(action, {
            outcome: "answered",
            said:
              action.kind === "stop"
                ? `They put the request away without answering: ${workerWords(place)} was not stopped.`
                : `They put it away without answering: nothing was sent to ${workerWords(place)}.`,
          });
          return { questionId: input.actionId, settled: "dismissed" as const };
        }),
      ),
    );
  });

  return GoalCriticalActions.of({
    request,
    messageNow,
    pendingQuestion,
    answer,
    dismiss,
    withdrawForGoal,
    withdrawForSession,
    sweep,
  });
});

/**
 * The startup sweep (fix 2): what a stopped server left pending in one target. A pending
 * row nobody claimed and requested before this process started is withdrawn
 * ({@link RESTART_WITHDRAWN_OUTCOME}, which the session's resume note names). A row an
 * Approve once or a Stop worker of the **stopped** process claimed is recorded as far as it
 * is known — approved, with its message delivered when the message is on record, else
 * uncertain — never as "nothing was sent". A claim of this process is its answer in flight,
 * and left to it.
 */
const sweepPending = (deps: {
  readonly stores: TargetStores["Service"];
  readonly targetId: string;
  readonly startedBefore: number;
  readonly around: <A, E>(
    actionId: string,
    body: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
  readonly closed: (
    action: StoredCriticalAction,
    settled: "answered" | "withdrawn",
  ) => Effect.Effect<void>;
}): Effect.Effect<CriticalActionsSwept> =>
  Effect.gen(function* () {
    const onStore = <A, E>(
      body: (
        store: Effect.Success<ReturnType<TargetStores["Service"]["open"]>>,
      ) => Effect.Effect<A, E>,
    ) => Effect.scoped(Effect.flatMap(deps.stores.open(deps.targetId), body));
    const pending = yield* onStore((store) =>
      store.pendingCriticalActions({ targetId: deps.targetId }),
    ).pipe(Effect.orElseSucceed(() => []));
    const withdrawn: string[] = [];
    const cut: string[] = [];
    for (const action of pending) {
      const stale =
        action.claim === null
          ? action.requestedAt < deps.startedBefore
          : action.claimedAt !== null && action.claimedAt < deps.startedBefore;
      if (!stale) continue;
      const outcome =
        action.claim === null
          ? RESTART_WITHDRAWN_OUTCOME
          : yield* cutOutcome(action, deps.stores);
      const done = yield* deps
        .around(
          action.actionId,
          onStore((store) =>
            store.settleCriticalAction({
              actionId: action.actionId,
              state: action.claim === null ? "withdrawn" : "approved",
              outcome,
              claim: action.claim ?? undefined,
            }),
          ),
        )
        .pipe(Effect.orElseSucceed(() => undefined));
      if (done === undefined) continue;
      (action.claim === null ? withdrawn : cut).push(action.actionId);
      yield* deps.closed(
        done,
        action.claim === null ? "withdrawn" : "answered",
      );
    }
    if (withdrawn.length > 0 || cut.length > 0)
      yield* Effect.logWarning(
        "critical actions a stopped server left pending were settled",
        { targetId: deps.targetId, withdrawn, cut },
      );
    return { withdrawn, cut };
  });

/**
 * What an approval or a stop the server's stop cut is recorded as: the operator approved it,
 * and how far it got is said plainly — delivered when its message is on record, else
 * uncertain, never "nothing was sent".
 */
const cutOutcome = (
  action: StoredCriticalAction,
  stores: TargetStores["Service"],
): Effect.Effect<string> =>
  action.kind === "stop"
    ? Effect.succeed(CUT_UNCERTAIN_STOP)
    : Effect.scoped(
        Effect.flatMap(stores.open(action.targetId), (store) =>
          store.attemptGoalMessageById(
            derivedMessageId(
              action.callerScope,
              `${action.operationId}:${action.actionId}`,
            ),
          ),
        ),
      ).pipe(
        Effect.map((message) =>
          message !== undefined ? CUT_DELIVERED : CUT_UNCERTAIN_MESSAGE,
        ),
        Effect.orElseSucceed(() => CUT_UNREADABLE),
      );

/**
 * What the operator is told when an approval's outcome is uncertain (fix 4, F1): the dock
 * closes, and this stays in the chat above the box.
 */
export const uncertainNotice = (
  kind: CriticalActionClaim,
  worker: string,
): string =>
  kind === "approving"
    ? `bit could not confirm the message reached ${worker}. It may have. Check the worker before approving it again.`
    : `bit could not confirm ${worker} was stopped. Check its attempt before asking it to stop again.`;

/** What End session records on the actions it withdraws. */
const SESSION_ENDED_OUTCOME =
  "withdrawn: the operator ended this goal-agent session before answering; nothing was sent or stopped";

/** The caller scope a goal-agent session writes under (for tests and the tools). */
export const goalSessionScope = (caller: {
  readonly targetId: string;
  readonly goalId: string;
  readonly goalSessionId: string;
}): string => callerScopeOf({ _tag: "goal", ...caller });
