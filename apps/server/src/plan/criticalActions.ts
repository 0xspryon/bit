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
 *   request asks. Stop worker stops it exactly as Stop worker… does, the reason recorded as
 *   "stopped by you at the goal agent's request: <reason>". Anything else stops nothing.
 *
 * ## Why the answer is a message, not the tool's result
 *
 * The tool answers at once that the operator was asked and nothing was done yet; the
 * operator's choice reaches the session afterwards as a bit-only message
 * (`critical-action-answer`). A tool call cannot wait on a person: bit registers OpenCode's
 * MCP servers with a 60 s execution limit, and its own listener closes a connection idle for
 * 60 s. The pending row is durable, so the dock and Needs your attention survive a reload;
 * a restart withdraws it (its session is dormant and its tool call long answered).
 *
 * ## Ordering
 *
 * One permit per action: an answer re-reads the row under it, so two tabs answering at once
 * act once. Approve once **delivers first and settles after** (the message's own record is
 * written by the supervisor only once the harness took it); a delivery that fails settles
 * the action `withdrawn` with the reason, and nothing is recorded as sent.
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
  Context,
  Effect,
  Layer,
  Option,
  PubSub,
  Schema,
  Semaphore,
} from "effect";

import { derivedMessageId } from "../harness/messageId";
import { newCriticalActionId } from "../persistence/identifier";
import type { StoredCriticalAction } from "../persistence/goalSessionStore";
import { callerScopeOf, type GoalCaller } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import { RunNarrations } from "../run/narration";
import { RunSupervisor } from "../run/supervisor";
import { AttemptSettlements, type AttemptSettled } from "../run/steering";
import { GoalConversations } from "./goalConversation";
import {
  APPROVE_ONCE,
  CRITICAL_FIELD_KEY,
  DENY,
  DONT_STOP,
  READ_ONLY_INSTEAD,
  STOP_WORKER,
  criticalActionQuestion,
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
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

/** The stop reason an approved stop request records on the attempt. */
export const goalAgentStopReason = (reason: string): string =>
  `stopped by you at the goal agent's request: ${reason}`;

export class GoalCriticalActions extends Context.Service<
  GoalCriticalActions,
  {
    /**
     * Records a critical action the goal agent asks for, `pending`, and puts it in the
     * session's dock. Refused when the attempt is not one of its goal's, or is not running
     * in this process. A retry under the same operation id answers the action it recorded.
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
     * close and nothing is sent or stopped. Answers how many.
     */
    readonly withdrawForGoal: (
      targetId: string,
      goalId: string,
    ) => Effect.Effect<number>;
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
  static readonly unavailable: Layer.Layer<GoalCriticalActions> = Layer.succeed(
    GoalCriticalActions,
    GoalCriticalActions.of({
      request: (input) =>
        Effect.fail(
          new CriticalActionRefused({
            reason: "not_running",
            detail: `attempt ${input.attemptId} is not running here: this server has no agent harness`,
          }),
        ),
      pendingQuestion: () => Effect.succeed(undefined),
      answer: (input) => Effect.fail(settledRefusal(input.actionId)),
      dismiss: (input) => Effect.fail(settledRefusal(input.actionId)),
      withdrawForGoal: () => Effect.succeed(0),
    }),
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

const make = Effect.fnUntraced(function* () {
  const stores = yield* TargetStores;
  const supervisor = yield* RunSupervisor;
  const conversations = yield* GoalConversations;
  const narrations = yield* RunNarrations;

  /**
   * One permit per action, held by every answer, dismissal and withdrawal of it, so two of
   * them never run at once (fix 1). Reference-counted and dropped at zero: deleting an
   * entry a waiter still held would let a third caller make a fresh permit and run beside
   * it — two Approves telling the agent "approved" twice.
   */
  const permits = new Map<
    string,
    { readonly lock: Semaphore.Semaphore; holders: number }
  >();
  const withPermit = <A, E, R>(
    actionId: string,
    body: Effect.Effect<A, E, R>,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const held = permits.get(actionId) ?? {
          lock: Semaphore.makeUnsafe(1),
          holders: 0,
        };
        held.holders += 1;
        permits.set(actionId, held);
        return held;
      }),
      (held) => Semaphore.withPermit(held.lock)(body),
      (held) =>
        Effect.sync(() => {
          held.holders -= 1;
          if (held.holders === 0) permits.delete(actionId);
        }),
    );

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

  /** Publishes the dock's question, or its settling, on the session's narration. */
  const publish = (
    action: StoredCriticalAction,
    detail:
      | { readonly _tag: "asked"; readonly question: PendingQuestion }
      | {
          readonly _tag: "settled";
          readonly settled: "answered" | "dismissed" | "withdrawn";
        },
  ) =>
    Effect.gen(function* () {
      const held = conversations.live(action.goalSessionId);
      if (held === undefined) return;
      const at = Date.now();
      yield* narrations.publish({
        targetId: action.targetId,
        subject: {
          _tag: "goal",
          goalId: action.goalId,
          goalSessionId: action.goalSessionId,
        },
        harnessSessionId: held.sessionId,
        entry: {
          type: "bit.critical_action",
          sequence: undefined,
          at,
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

  /**
   * Tells the session what came of its action: a bit-only message, queued — **only into a
   * session this process holds** (fix 1). A dormant or closed session is never reopened by
   * bit on its own: the answer is dropped, and the action's row (its state and outcome, and
   * the `intent.critical_action.settled` event) is the record of it.
   */
  const tell = (
    action: StoredCriticalAction,
    words: string,
    operatorWords?: string,
  ) =>
    conversations.live(action.goalSessionId) === undefined
      ? Effect.logInfo(
          "a critical action was settled while its goal-agent session is not held; the session is not reopened to be told, and the record holds the answer",
          { actionId: action.actionId, goalSessionId: action.goalSessionId },
        )
      : conversations
          .send({
            targetId: action.targetId,
            goalId: action.goalId,
            goalSessionId: action.goalSessionId,
            text: criticalActionAnswerMessage({
              actionId: action.actionId,
              words,
              operatorWords,
            }),
            urgency: "queued",
            bitMessage: true,
          })
          .pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "a critical action was settled and its goal-agent session could not be told; the record holds the answer",
                { actionId: action.actionId, cause },
              ),
            ),
          );

  const settle = (
    action: StoredCriticalAction,
    state: "approved" | "read_only" | "denied" | "dismissed" | "withdrawn",
    outcome: string | null,
  ) =>
    onStore(action.targetId, (store) =>
      store.settleCriticalAction({ actionId: action.actionId, state, outcome }),
    ).pipe(
      Effect.mapError(
        (failure) =>
          new QuestionRefused({
            questionId: action.actionId,
            reason: "harness_unreachable",
            detail: `the answer could not be recorded (${failure.message}); nothing more was done`,
          }),
      ),
    );

  const request: GoalCriticalActions["Service"]["request"] = Effect.fn(
    "GoalCriticalActions.request",
  )(function* (input) {
    const caller = input.caller;
    const unavailable = (failure: { readonly message: string }) =>
      new CriticalActionRefused({
        reason: "unavailable",
        detail: `the target's database could not be read (${failure.message}); nothing was asked`,
      });
    /*
     * The receipt first (fix 1, M1): a retry of the same request answers the action it
     * recorded, whatever has happened since; the same operation id with another request
     * is a conflict, and nothing new is asked.
     */
    const prior = yield* onStore(caller.targetId, (store) =>
      store.criticalActionByOperation(caller.callerScope, input.operationId),
    ).pipe(Effect.mapError(unavailable));
    if (prior !== undefined) {
      if (
        prior.kind !== input.kind ||
        prior.attemptId !== input.attemptId ||
        prior.message !== input.message ||
        prior.why !== input.why
      ) {
        return yield* new CriticalActionRefused({
          reason: "conflict",
          detail: `operation ${input.operationId} was already used for another request (${prior.kind === "stop" ? "a stop request" : "a critical message"} about attempt ${prior.attemptId}, ${prior.actionId}, now ${prior.state}); nothing new was asked. Use a new operation id for a new request.`,
        });
      }
      const place = yield* placeOf(caller.targetId, prior);
      return { action: prior, replayed: true, worker: workerWords(place) };
    }
    const found = yield* onStore(caller.targetId, (store) =>
      Effect.gen(function* () {
        const row = yield* store.loadAttempt(input.attemptId, caller.targetId);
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
          ? new CriticalActionRefused({
              reason: "conflict",
              detail: failure.detail,
            })
          : unavailable(failure),
      ),
    );
    const place = yield* placeOf(caller.targetId, recorded.action);
    if (!recorded.replayed && recorded.action.state === "pending") {
      yield* publish(recorded.action, {
        _tag: "asked",
        question: criticalActionQuestion({
          action: recorded.action,
          harnessSessionId: held.sessionId,
          ...place,
        }),
      });
    }
    return { ...recorded, worker: workerWords(place) };
  });

  const pendingQuestion: GoalCriticalActions["Service"]["pendingQuestion"] = (
    input,
  ) =>
    Effect.gen(function* () {
      const pending = yield* onStore(input.targetId, (store) =>
        store.pendingCriticalActions({ goalSessionId: input.goalSessionId }),
      );
      const first = pending[0];
      if (first === undefined) return undefined;
      const place = yield* placeOf(input.targetId, first);
      return criticalActionQuestion({
        action: first,
        harnessSessionId: input.harnessSessionId,
        ...place,
      });
    }).pipe(Effect.orElseSucceed(() => undefined));

  /** The pending action, checked against the goal and session the request names. */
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
      // An ended goal acts on nothing (fix 1): what its end did not withdraw yet, this does.
      const goal = yield* onStore(input.targetId, (store) =>
        store.loadGoal(action.goalId),
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (goal === undefined || !goalIsOpen(goal.status)) {
        yield* settle(
          action,
          "withdrawn",
          "withdrawn: the goal ended before the operator answered; nothing was sent or stopped",
        ).pipe(Effect.ignore);
        yield* publish(action, { _tag: "settled", settled: "withdrawn" });
        return yield* settledRefusal(
          input.actionId,
          "This goal has ended, so its critical actions were withdrawn: nothing was sent or stopped.",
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
   * finishes first.
   */
  const withdrawForAttempt = (settled: AttemptSettled) =>
    Effect.gen(function* () {
      const pending = yield* onStore(settled.targetId, (store) =>
        store.pendingCriticalActions({ targetId: settled.targetId }),
      ).pipe(Effect.orElseSucceed(() => []));
      for (const action of pending.filter(
        (candidate) => candidate.attemptId === settled.attemptId,
      )) {
        yield* withPermit(
          action.actionId,
          Effect.gen(function* () {
            const outcome = `withdrawn: the worker's attempt settled (${settled.status}) before the operator answered; nothing was sent or stopped`;
            const done = yield* settle(action, "withdrawn", outcome).pipe(
              Effect.orElseSucceed(() => undefined),
            );
            if (done === undefined) return;
            yield* publish(action, { _tag: "settled", settled: "withdrawn" });
            const place = yield* placeOf(action.targetId, action);
            yield* tell(
              action,
              `Before the operator answered, ${workerWords(place)}'s attempt ended (${settled.status}), so your ${action.kind === "stop" ? "request to stop it" : "critical message"} was withdrawn: nothing was ${action.kind === "stop" ? "stopped" : "sent"}.`,
            );
          }),
        );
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

  /**
   * Withdraws every pending critical action of one goal (fix 1): its end. The docks close;
   * nothing is sent or stopped, and an answer after it is refused.
   */
  const withdrawForGoal: GoalCriticalActions["Service"]["withdrawForGoal"] = (
    targetId,
    goalId,
  ) =>
    Effect.gen(function* () {
      const pending = yield* onStore(targetId, (store) =>
        store.pendingCriticalActions({ goalId }),
      ).pipe(Effect.orElseSucceed(() => []));
      for (const action of pending)
        yield* withPermit(
          action.actionId,
          Effect.gen(function* () {
            const done = yield* settle(
              action,
              "withdrawn",
              "withdrawn: the goal ended before the operator answered; nothing was sent or stopped",
            ).pipe(Effect.orElseSucceed(() => undefined));
            if (done !== undefined)
              yield* publish(action, { _tag: "settled", settled: "withdrawn" });
          }),
        );
      return pending.length;
    });

  const answer: GoalCriticalActions["Service"]["answer"] = Effect.fn(
    "GoalCriticalActions.answer",
  )(function* (input) {
    return yield* withPermit(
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

        if (action.kind === "stop") {
          if (choice !== STOP_WORKER) {
            const own = choice === DONT_STOP ? undefined : choice;
            const settled = yield* settle(
              action,
              "denied",
              own ?? "the operator chose not to stop it",
            );
            if (settled === undefined)
              return yield* settledRefusal(input.actionId);
            yield* publish(action, { _tag: "settled", settled: "answered" });
            yield* tell(
              action,
              `They did not stop ${worker}: nothing was stopped, and it carries on.`,
              own,
            );
            return {
              questionId: input.actionId,
              settled: "answered" as const,
            };
          }
          const stopped = yield* Effect.result(
            supervisor.stop(action.attemptId, goalAgentStopReason(action.why)),
          );
          if (stopped._tag === "Failure") {
            // The attempt's own state, not the supervisor's restart wording (fix 1).
            const status = yield* attemptStatus(action);
            const why = `${worker} was no longer running (its attempt is ${status}), so nothing was stopped`;
            yield* settle(action, "withdrawn", why);
            yield* publish(action, { _tag: "settled", settled: "withdrawn" });
            yield* tell(action, `They chose Stop worker, but ${why}.`);
            return yield* settledRefusal(
              input.actionId,
              `${why}. The request was withdrawn.`,
            );
          }
          yield* settle(
            action,
            "approved",
            `stopped (${stopped.success.status})`,
          );
          yield* publish(action, { _tag: "settled", settled: "answered" });
          yield* tell(
            action,
            `They chose Stop worker: ${worker} was stopped, recorded as "${goalAgentStopReason(action.why)}". Its intent goes back to open; only the operator resumes it.`,
          );
          return { questionId: input.actionId, settled: "answered" as const };
        }

        // A message.
        if (choice === APPROVE_ONCE) {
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
          if (delivered._tag === "Failure") {
            const why = `the message could not reach ${worker} (${delivered.failure.detail})`;
            yield* settle(action, "withdrawn", why);
            yield* publish(action, { _tag: "settled", settled: "withdrawn" });
            yield* tell(
              action,
              `They chose Approve once, but ${why}. Nothing was sent.`,
            );
            return yield* settledRefusal(
              input.actionId,
              `${why}. Nothing was sent, and the request was withdrawn.`,
            );
          }
          yield* settle(action, "approved", "delivered");
          yield* publish(action, { _tag: "settled", settled: "answered" });
          yield* tell(
            action,
            `They chose Approve once: your message was delivered to ${worker} and recorded on its attempt with their approval. The approval covered that one message; a further critical message asks again.`,
          );
          return { questionId: input.actionId, settled: "answered" as const };
        }
        const state = choice === READ_ONLY_INSTEAD ? "read_only" : "denied";
        const own =
          choice === READ_ONLY_INSTEAD || choice === DENY ? undefined : choice;
        const settled = yield* settle(
          action,
          state,
          state === "read_only"
            ? "the operator chose read-only instead"
            : (own ?? "the operator denied it"),
        );
        if (settled === undefined) return yield* settledRefusal(input.actionId);
        yield* publish(action, { _tag: "settled", settled: "answered" });
        yield* tell(
          action,
          state === "read_only"
            ? `They chose Read-only instead: nothing was sent to ${worker}. You must not ask the worker for a write. Ask it for a read only, or tell the operator what reading alone can establish.`
            : `They did not approve it: nothing was sent to ${worker}. Tell them what you will do instead.`,
          own,
        );
        return { questionId: input.actionId, settled: "answered" as const };
      }),
    );
  });

  const dismiss: GoalCriticalActions["Service"]["dismiss"] = Effect.fn(
    "GoalCriticalActions.dismiss",
  )(function* (input) {
    return yield* withPermit(
      input.actionId,
      Effect.gen(function* () {
        const action = yield* pendingFor(input);
        const settled = yield* settle(
          action,
          "dismissed",
          "put away without an answer",
        );
        if (settled === undefined) return yield* settledRefusal(input.actionId);
        yield* publish(action, { _tag: "settled", settled: "dismissed" });
        const place = yield* placeOf(action.targetId, action);
        yield* tell(
          action,
          action.kind === "stop"
            ? `They put the request away without answering: ${workerWords(place)} was not stopped.`
            : `They put it away without answering: nothing was sent to ${workerWords(place)}.`,
        );
        return { questionId: input.actionId, settled: "dismissed" as const };
      }),
    );
  });

  return GoalCriticalActions.of({
    request,
    pendingQuestion,
    answer,
    dismiss,
    withdrawForGoal,
  });
});

/** The caller scope a goal-agent session writes under (for tests and the tools). */
export const goalSessionScope = (caller: {
  readonly targetId: string;
  readonly goalId: string;
  readonly goalSessionId: string;
}): string => callerScopeOf({ _tag: "goal", ...caller });
