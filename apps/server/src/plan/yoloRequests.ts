/**
 * The goal agent's `request_yolo_mode` (round yolo1): it asks, the operator answers in the
 * chat's question dock, and only their **Turn on** turns YOLO mode on — through
 * {@link YoloMode}'s one function, whose check may still refuse. The agent holds nothing that
 * turns it on.
 *
 * Shaped after the critical actions (`plan/criticalActions.ts`), which argue each of these:
 *
 * - A request is a row before the operator is asked, and it settles once: turned on, refused
 *   by the check, not yet, or withdrawn — by a server that stopped, the session's or the
 *   goal's end, or the operator turning the mode on with the goal's switch meanwhile.
 * - An answer runs in this service's scope, not in the request's fiber, so a browser that
 *   leaves cannot cut it between the switch and the record.
 * - The agent is told in a message of bit's, into a session this process holds. One that is
 *   not held is told when it is resumed (`untoldYoloNotice`).
 */
import {
  goalIsOpen,
  QuestionRefused,
  YoloRefused,
  type QuestionAnswers,
  type QuestionSettled,
} from "@bit/contracts";
import { yoloAnswerMessage } from "@bit/prompts";
import {
  Context,
  Effect,
  Fiber,
  Layer,
  Option,
  PubSub,
  Schema,
  Semaphore,
  Stream,
} from "effect";

import { RunNarrations } from "../run/narration";
import { LoopSignals } from "../run/steering";
import type { GoalCaller } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import type { StoredYoloRequest } from "../persistence/yoloStore";
import { GoalConversations } from "./goalConversation";
import { YoloMode } from "./yoloMode";
import {
  GOAL_ENDED,
  isYoloRequestId,
  NOT_YET,
  RESTART_WITHDRAWN,
  SESSION_ENDED,
  SWITCHED_ON,
  toldOf,
  TURN_ON,
  YOLO_FIELD_KEY,
  yoloNarration,
} from "./yoloQuestion";

export { isYoloRequestId };

/** Why nothing was asked. */
export class YoloAskRefused extends Schema.TaggedError<YoloAskRefused>()(
  "YoloAskRefused",
  {
    reason: Schema.Literals([
      "goal_ended",
      "already_on",
      "request_open",
      "conflict",
      "cannot_turn_on",
      "session_not_held",
      "unavailable",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface YoloAsked {
  readonly request: StoredYoloRequest;
  readonly replayed: boolean;
}

interface Answering {
  readonly targetId: string;
  readonly goalId: string;
  readonly goalSessionId?: string | undefined;
  readonly requestId: string;
}

export class YoloRequests extends Context.Service<
  YoloRequests,
  {
    readonly request: (input: {
      readonly caller: GoalCaller;
      readonly operationId: string;
      readonly summary: string;
    }) => Effect.Effect<YoloAsked, YoloAskRefused>;
    readonly answer: (
      input: Answering & { readonly answers: QuestionAnswers },
    ) => Effect.Effect<QuestionSettled, QuestionRefused>;
    readonly dismiss: (
      input: Answering,
    ) => Effect.Effect<QuestionSettled, QuestionRefused>;
    /** End session withdraws the session's open request. */
    readonly withdrawForSession: (
      targetId: string,
      goalSessionId: string,
    ) => Effect.Effect<void>;
    /** What a stopped server left open in one target; answers the ids it withdrew. */
    readonly sweep: (
      targetId: string,
      startedBefore: number,
    ) => Effect.Effect<readonly string[]>;
  }
>()("bit/plan/YoloRequests") {
  static readonly layer: Layer.Layer<
    YoloRequests,
    never,
    TargetStores | YoloMode | GoalConversations | RunNarrations
  > = Layer.effect(
    YoloRequests,
    Effect.suspend(() => make()),
  );
}

/** How long an answer waits for its session to be told (`criticalActions.ts`'s own). */
const TELL_GRACE = "1 second";

const settledRefusal = (requestId: string, detail?: string) =>
  new QuestionRefused({
    questionId: requestId,
    reason: "settled",
    detail:
      detail ??
      "This question about YOLO mode was already settled, so this answer did nothing.",
  });

const newRequestId = (): string =>
  `yrq_${crypto.randomUUID().replaceAll("-", "")}`;

const make = Effect.fnUntraced(function* () {
  const stores = yield* TargetStores;
  const mode = yield* YoloMode;
  const conversations = yield* GoalConversations;
  const narrations = yield* RunNarrations;
  const signals = yield* Effect.serviceOption(LoopSignals);
  const serviceScope = yield* Effect.scope;
  const detached = <A, E>(body: Effect.Effect<A, E>) =>
    Effect.flatMap(Effect.forkIn(body, serviceScope), Fiber.join);
  /**
   * One at a time over all of them: an answer, a withdrawal and a new question never race.
   * They are rare, and each is a few writes.
   */
  const permit = Semaphore.makeUnsafe(1);
  const alone = <A, E, R>(body: Effect.Effect<A, E, R>) =>
    Semaphore.withPermit(permit)(body);

  type Store = Effect.Success<ReturnType<TargetStores["Service"]["open"]>>;
  const onStore = <A, E>(
    targetId: string,
    body: (store: Store) => Effect.Effect<A, E>,
  ) => Effect.scoped(Effect.flatMap(stores.open(targetId), body));

  const narrate = (
    request: StoredYoloRequest,
    detail: "asked" | "answered" | "dismissed" | "withdrawn",
  ) =>
    Effect.gen(function* () {
      const held = conversations.live(request.goalSessionId);
      const harnessSessionId =
        held?.sessionId ??
        (yield* onStore(request.targetId, (store) =>
          store.goalSessionById(request.goalSessionId),
        ).pipe(
          Effect.map((row) => row?.harnessSessionId),
          Effect.orElseSucceed(() => undefined),
        ));
      if (harnessSessionId === undefined) return;
      yield* narrations.publish(
        yoloNarration(request, harnessSessionId, detail),
      );
    });

  /** Told when the session takes the message, never when this returns. */
  const tell = (request: StoredYoloRequest) =>
    Effect.gen(function* () {
      const told = toldOf(request);
      if (told === undefined) return;
      if (conversations.live(request.goalSessionId) === undefined) return;
      const markTold = onStore(request.targetId, (store) =>
        store.markYoloRequestTold(request.requestId),
      ).pipe(Effect.ignore);
      const telling = yield* Effect.forkIn(
        conversations
          .send({
            targetId: request.targetId,
            goalId: request.goalId,
            goalSessionId: request.goalSessionId,
            text: yoloAnswerMessage(told),
            urgency: "queued",
            bitMessage: true,
            onTaken: markTold,
          })
          .pipe(
            Effect.flatMap((accepted) =>
              accepted.conversation === "continued" ? Effect.void : markTold,
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "a question about YOLO mode was settled and its goal chat could not be told; it is told when it is resumed",
                { requestId: request.requestId, cause },
              ),
            ),
          ),
        serviceScope,
      );
      yield* Fiber.await(telling).pipe(Effect.timeoutOption(TELL_GRACE));
    });

  /** Settles the row, closes the dock and tells the agent; `undefined` when it was settled. */
  const settle = (
    request: StoredYoloRequest,
    state: "turned_on" | "refused" | "not_yet" | "withdrawn",
    outcome: string | null,
    dock: "answered" | "dismissed" | "withdrawn",
  ) =>
    Effect.gen(function* () {
      const settled = yield* onStore(request.targetId, (store) =>
        store.settleYoloRequest(request.requestId, state, outcome),
      );
      if (settled === undefined) return undefined;
      yield* narrate(settled, dock);
      yield* tell(settled);
      return settled;
    });

  const withdraw = (request: StoredYoloRequest, because: string) =>
    settle(request, "withdrawn", because, "withdrawn").pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "a question about YOLO mode could not be withdrawn; the next start does",
          { requestId: request.requestId, cause },
        ),
      ),
    );

  const unavailable = (failure: { readonly message: string }) =>
    new YoloAskRefused({
      reason: "unavailable",
      detail: `the target's database could not be read or written, so nothing was asked: ${failure.message}`,
    });

  const request: YoloRequests["Service"]["request"] = (input) =>
    detached(
      alone(
        Effect.gen(function* () {
          const { caller } = input;
          if (conversations.live(caller.goalSessionId) === undefined)
            return yield* new YoloAskRefused({
              reason: "session_not_held",
              detail:
                "this goal chat is not held by the server, so the operator could not be asked in it; nothing was asked",
            });
          // What would refuse Turn on is said now, while the agent can still have it fixed.
          yield* mode
            .check({ targetId: caller.targetId, goalId: caller.goalId })
            .pipe(
              Effect.mapError(
                (failure) =>
                  new YoloAskRefused({
                    reason:
                      failure.reason === "unavailable"
                        ? "unavailable"
                        : "cannot_turn_on",
                    detail: `the operator was NOT asked, because YOLO mode cannot be turned on now. ${failure.detail} Tell the operator this; call request_yolo_mode again once it is fixed.`,
                  }),
              ),
            );
          const asked = yield* onStore(caller.targetId, (store) =>
            store.openYoloRequest(caller, {
              requestId: newRequestId(),
              operationId: input.operationId,
              summary: input.summary,
            }),
          ).pipe(
            Effect.mapError((failure) =>
              failure._tag === "YoloWriteRefused"
                ? new YoloAskRefused({
                    reason:
                      failure.reason === "goal_ended" ||
                      failure.reason === "already_on" ||
                      failure.reason === "request_open"
                        ? failure.reason
                        : "conflict",
                    detail: failure.detail,
                  })
                : unavailable(failure),
            ),
          );
          if (!asked.replayed && asked.request.state === "pending") {
            // A critical action is in the dock first; the question follows it.
            const critical = yield* onStore(caller.targetId, (store) =>
              store.pendingCriticalActions({
                goalSessionId: caller.goalSessionId,
              }),
            ).pipe(Effect.orElseSucceed(() => []));
            if (critical.length === 0) yield* narrate(asked.request, "asked");
          }
          return asked;
        }),
      ),
    );

  /** The open request an answer names, or why it can do nothing. Under the permit. */
  const openOne = (input: Answering) =>
    Effect.gen(function* () {
      const read = yield* onStore(input.targetId, (store) =>
        Effect.gen(function* () {
          const found = yield* store.yoloRequest(input.requestId);
          if (found === undefined) return undefined;
          return {
            found,
            goal: yield* store.loadGoal(found.goalId),
            session: yield* store.goalSessionById(found.goalSessionId),
          };
        }),
      ).pipe(
        Effect.mapError(
          (failure) =>
            new QuestionRefused({
              questionId: input.requestId,
              reason: "harness_unreachable",
              detail: `the question could not be read (${failure.message}); YOLO mode was not changed`,
            }),
        ),
      );
      if (
        read === undefined ||
        read.found.goalId !== input.goalId ||
        (input.goalSessionId !== undefined &&
          read.found.goalSessionId !== input.goalSessionId)
      )
        return yield* settledRefusal(
          input.requestId,
          "No question about YOLO mode with this id waits in this chat; nothing was changed.",
        );
      if (read.found.state !== "pending")
        return yield* settledRefusal(input.requestId);
      if (read.goal === undefined || !goalIsOpen(read.goal.status)) {
        yield* withdraw(read.found, GOAL_ENDED);
        return yield* settledRefusal(
          input.requestId,
          "This goal has ended, so the question was withdrawn: YOLO mode was not turned on.",
        );
      }
      if (read.session === undefined || read.session.endedAt !== null) {
        yield* withdraw(read.found, SESSION_ENDED);
        return yield* settledRefusal(
          input.requestId,
          "This chat has ended, so the question was withdrawn: YOLO mode was not turned on.",
        );
      }
      return read.found;
    });

  const lostWrite = (requestId: string) => (failure: { message: string }) =>
    new QuestionRefused({
      questionId: requestId,
      reason: "harness_unreachable",
      detail: `the answer could not be recorded (${failure.message}); look at the goal's YOLO switch before you answer again`,
    });

  const answer: YoloRequests["Service"]["answer"] = (input) =>
    detached(
      alone(
        Effect.gen(function* () {
          const open = yield* openOne(input);
          const given = (input.answers[YOLO_FIELD_KEY] ?? [])
            .map((value) => value.trim())
            .filter((value) => value !== "");
          const choice = given[0];
          if (
            choice === undefined ||
            given.length !== 1 ||
            Object.keys(input.answers).some((key) => key !== YOLO_FIELD_KEY)
          )
            return yield* new QuestionRefused({
              questionId: input.requestId,
              reason: "invalid",
              detail:
                "This question takes one answer: one of its choices, or your own words.",
            });
          const answered = {
            questionId: input.requestId,
            settled: "answered" as const,
          };
          const lost = lostWrite(input.requestId);
          if (choice !== TURN_ON) {
            // Their own words never turn it on: only the choice does.
            yield* settle(
              open,
              "not_yet",
              choice === NOT_YET ? null : choice,
              "answered",
            ).pipe(Effect.mapError(lost));
            return answered;
          }
          const turned = yield* Effect.result(
            mode.turnOn(
              { targetId: open.targetId, goalId: open.goalId },
              { by: "chat", goalSessionId: open.goalSessionId },
            ),
          );
          if (turned._tag === "Success") {
            yield* settle(open, "turned_on", null, "answered").pipe(
              Effect.mapError(lost),
            );
            return answered;
          }
          const detail =
            turned.failure instanceof YoloRefused
              ? turned.failure.detail
              : String(turned.failure);
          yield* settle(open, "refused", detail, "answered").pipe(
            Effect.mapError(lost),
          );
          // The dock is gone; the line under the message box says it to the operator.
          return { ...answered, notice: detail };
        }),
      ),
    );

  const dismiss: YoloRequests["Service"]["dismiss"] = (input) =>
    detached(
      alone(
        Effect.gen(function* () {
          const open = yield* openOne(input);
          yield* settle(open, "not_yet", null, "dismissed").pipe(
            Effect.mapError(lostWrite(input.requestId)),
          );
          return {
            questionId: input.requestId,
            settled: "dismissed" as const,
          };
        }),
      ),
    );

  const withdrawWhere = (
    targetId: string,
    which: (request: StoredYoloRequest) => boolean,
    because: string,
  ) =>
    alone(
      Effect.gen(function* () {
        const open = yield* onStore(
          targetId,
          (store) => store.pendingYoloRequests,
        ).pipe(Effect.orElseSucceed(() => []));
        for (const each of open.filter(which)) yield* withdraw(each, because);
      }),
    );

  const withdrawForSession: YoloRequests["Service"]["withdrawForSession"] = (
    targetId,
    goalSessionId,
  ) =>
    withdrawWhere(
      targetId,
      (each) => each.goalSessionId === goalSessionId,
      SESSION_ENDED,
    );

  // The goal ended, or the operator turned the mode on with the switch: read from the goal,
  // as a signal only says that something changed. The one that turned it on is settled by
  // its own answer, which holds the permit.
  if (Option.isSome(signals))
    yield* Effect.forkScoped(
      Stream.runForEach(
        Stream.fromSubscription(
          yield* PubSub.subscribe(signals.value.published),
        ),
        (signal) => {
          if (signal._tag !== "goalChanged" && signal._tag !== "yoloTurnedOn")
            return Effect.void;
          const { targetId, goalId } = signal;
          return onStore(targetId, (store) =>
            Effect.all({
              goal: store.loadGoal(goalId),
              yolo: store.yoloOf(goalId),
            }),
          ).pipe(
            Effect.flatMap(({ goal, yolo }) => {
              const because =
                goal === undefined || !goalIsOpen(goal.status)
                  ? GOAL_ENDED
                  : yolo !== undefined
                    ? SWITCHED_ON
                    : undefined;
              return because === undefined
                ? Effect.void
                : withdrawWhere(
                    targetId,
                    (each) => each.goalId === goalId,
                    because,
                  );
            }),
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "a goal's open question about YOLO mode was not looked at",
                { targetId, goalId, cause },
              ),
            ),
          );
        },
      ),
    );

  const sweep: YoloRequests["Service"]["sweep"] = (targetId, startedBefore) =>
    alone(
      Effect.gen(function* () {
        const left = (yield* onStore(
          targetId,
          (store) => store.pendingYoloRequests,
        )).filter((each) => each.requestedAt < startedBefore);
        const withdrawn: string[] = [];
        for (const each of left) {
          // The server stopped between the operator's Turn on and its record: the mode is on.
          const yolo = yield* onStore(targetId, (store) =>
            store.yoloOf(each.goalId),
          );
          if (
            yolo !== undefined &&
            yolo.by === "chat" &&
            yolo.since >= each.requestedAt
          ) {
            yield* settle(each, "turned_on", null, "answered");
            continue;
          }
          yield* withdraw(each, RESTART_WITHDRAWN);
          withdrawn.push(each.requestId);
        }
        return withdrawn;
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.as(
          Effect.logWarning(
            "the questions about YOLO mode a stopped server left could not be settled",
            { targetId, cause },
          ),
          [] as readonly string[],
        ),
      ),
    );

  return YoloRequests.of({
    request,
    answer,
    dismiss,
    withdrawForSession,
    sweep,
  });
});
