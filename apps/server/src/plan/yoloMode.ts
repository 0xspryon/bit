/**
 * YOLO mode on one goal (round yolo1): the one way to turn it on, turning it off, and what bit
 * itself decides while it is on.
 *
 * - {@link YoloMode} `turnOn` is **the one function that turns it on**, whoever asks — the
 *   goal's switch, or the operator's "Turn on" in a chat. It asks {@link fallbackState}, the
 *   check an opening round makes, and refuses naming what is missing.
 * - `checkWaiting` is bit's own part: a positive or a report that could not be checked gets
 *   one more try, and is then marked **unchecked**, which holds nothing back. What a restart
 *   cut is found again by the same call: nothing is remembered but what the rows say, and
 *   which tries this process started, so that a try that never opened a row is not repeated
 *   for ever.
 */
import {
  YoloRefused,
  type GoalSettings,
  type YoloTurnedOnBy,
} from "@bit/contracts";
import { Context, Effect, Layer, Option, Semaphore } from "effect";

import { HarnessResolver } from "../harness/resolver";
import { operatorScope } from "../persistence/store";
import { TargetStores } from "../persistence/targetStores";
import type { StoredYolo } from "../persistence/yoloStore";
import { ReportReview } from "../run/reportReview";
import { LoopSignals, announce } from "../run/steering";
import { Triage } from "../run/triage";
import { fallbackState, type FallbackState } from "./fallbackAgent";

/** A goal, where it lives. */
export interface GoalPlace {
  readonly targetId: string;
  readonly goalId: string;
}

export type YoloAsker =
  | { readonly by: Extract<YoloTurnedOnBy, "switch"> }
  | {
      readonly by: Extract<YoloTurnedOnBy, "chat">;
      readonly goalSessionId: string;
    };

export class YoloMode extends Context.Service<
  YoloMode,
  {
    /** Turns it on, or refuses naming what is missing. One already on stays as it is. */
    readonly turnOn: (
      place: GoalPlace,
      how: YoloAsker,
    ) => Effect.Effect<StoredYolo, YoloRefused>;
    /** Turns it off. What runs goes on; nothing more is decided for the operator. */
    readonly turnOff: (place: GoalPlace) => Effect.Effect<void, YoloRefused>;
    /** Whether it could be turned on now, without turning it on. */
    readonly check: (place: GoalPlace) => Effect.Effect<void, YoloRefused>;
    /** Why the fallback main agent of these settings cannot stand in now, if it cannot. */
    readonly fallbackProblem: (
      settings: GoalSettings,
    ) => Effect.Effect<string | undefined>;
    /** One more try for what could not be checked, then `unchecked`. Never fails. */
    readonly checkWaiting: (place: GoalPlace) => Effect.Effect<void>;
  }
>()("bit/plan/YoloMode") {
  static readonly layer: Layer.Layer<
    YoloMode,
    never,
    TargetStores | HarnessResolver | Triage | ReportReview
  > = Layer.effect(
    YoloMode,
    Effect.suspend(() => make()),
  );
}

/** What a refused switch says is missing, and where to put it right. */
const missing = (state: Exclude<FallbackState, { _tag: "ready" }>) =>
  state._tag === "none"
    ? new YoloRefused({
        reason: "no_fallback",
        detail:
          "This goal has no fallback main agent. YOLO mode needs one, of another model family than the main agent. Choose it in the goal's Settings, then turn YOLO on.",
      })
    : new YoloRefused({
        reason: "fallback_unusable",
        detail: `The fallback main agent cannot stand in for the main agent now: ${state.why} YOLO mode was not turned on.`,
      });

const unavailable = (failure: { readonly message: string }) =>
  new YoloRefused({
    reason: "unavailable",
    detail: `The target's database could not be read or written, so nothing changed: ${failure.message}`,
  });

/** What an item is marked unchecked with. */
const couldNot = (reason: string | null): string =>
  `bit tried twice and could not check it${reason === null || reason.trim() === "" ? "" : `; the last try: ${reason.trim()}`}`.slice(
    0,
    1000,
  );

const make = Effect.fnUntraced(function* () {
  const stores = yield* TargetStores;
  const resolver = yield* HarnessResolver;
  const triage = yield* Triage;
  const reports = yield* ReportReview;
  const signals = yield* Effect.serviceOption(LoopSignals);

  type Store = Effect.Success<ReturnType<TargetStores["Service"]["open"]>>;
  const onStore = <A, E>(
    targetId: string,
    body: (store: Store) => Effect.Effect<A, E>,
  ) => Effect.scoped(Effect.flatMap(stores.open(targetId), body));

  const stateOf = (settings: GoalSettings) =>
    fallbackState(resolver, {
      fallback: settings.fallbackMain ?? undefined,
      main: settings.plannerChain.at(-1)?.pill,
    });

  const check: YoloMode["Service"]["check"] = (place) =>
    Effect.gen(function* () {
      const stored = yield* onStore(place.targetId, (store) =>
        store.goalSettings(place.goalId),
      ).pipe(Effect.mapError(unavailable));
      const state = yield* stateOf(stored.settings);
      if (state._tag !== "ready") return yield* missing(state);
    });

  const turnOn: YoloMode["Service"]["turnOn"] = (place, how) =>
    Effect.gen(function* () {
      yield* check(place);
      const yolo = yield* onStore(place.targetId, (store) =>
        Effect.andThen(
          store.turnOnYolo(
            {
              targetId: place.targetId,
              callerScope: operatorScope(place.targetId),
            },
            place.goalId,
            how,
          ),
          store.yoloOf(place.goalId),
        ),
      ).pipe(
        Effect.mapError((failure) =>
          failure._tag === "YoloWriteRefused"
            ? new YoloRefused({ reason: "goal_ended", detail: failure.detail })
            : unavailable(failure),
        ),
      );
      if (yolo === undefined)
        return yield* new YoloRefused({
          reason: "goal_ended",
          detail: "This goal ended meanwhile. YOLO mode was not turned on.",
        });
      yield* announce(signals, { _tag: "yoloTurnedOn", ...place });
      return yolo;
    });

  const turnOff: YoloMode["Service"]["turnOff"] = (place) =>
    onStore(place.targetId, (store) =>
      store.turnOffYolo(
        {
          targetId: place.targetId,
          callerScope: operatorScope(place.targetId),
        },
        place.goalId,
      ),
    ).pipe(Effect.mapError(unavailable), Effect.asVoid);

  /** The tries this process started, by claim, or by report and stage. */
  const tried = new Set<string>();
  /** One pass at a time: two signals never try one claim twice. */
  const oneAtATime = Semaphore.makeUnsafe(1);

  const giveUp = (
    place: GoalPlace,
    what: {
      readonly kind: "triage_pending" | "report_waiting";
      readonly id: string;
    },
    reason: string | null,
  ) =>
    Effect.gen(function* () {
      const marked = yield* onStore(place.targetId, (store) =>
        store.markUnchecked(what, couldNot(reason)),
      );
      if (marked === undefined) return;
      yield* Effect.logInfo("an item that could not be checked holds nothing", {
        ...place,
        ...what,
      });
      // As a verdict would have been: the chain it held is driven on.
      yield* announce(signals, {
        _tag: "triageSettled",
        ...place,
        intentId: marked.intentId,
      });
    });

  const checkWaiting: YoloMode["Service"]["checkWaiting"] = (place) =>
    oneAtATime
      .withPermit(
        Effect.gen(function* () {
          const read = yield* onStore(place.targetId, (store) =>
            Effect.gen(function* () {
              if ((yield* store.yoloOf(place.goalId)) === undefined)
                return undefined;
              return {
                claims: yield* store.pendingTriagesOfGoal(place.goalId),
                reports: yield* store.failedReportsOfGoal(place.goalId),
              };
            }),
          );
          if (read === undefined) return;
          for (const claim of read.claims) {
            if (triage.checking(claim.triageId)) continue;
            const what = {
              kind: "triage_pending",
              id: claim.triageId,
            } as const;
            if (claim.tried || tried.has(claim.triageId)) {
              yield* giveUp(place, what, claim.reason);
              continue;
            }
            tried.add(claim.triageId);
            const started = yield* Effect.result(
              triage.retriage(place.targetId, claim.triageId, "yolo"),
            );
            if (started._tag === "Success") continue;
            // Another check of it runs: how that one ends is heard like any other.
            if (started.failure.busy === true) tried.delete(claim.triageId);
            else yield* giveUp(place, what, started.failure.detail);
          }
          for (const report of read.reports) {
            if (reports.checking(report.reportId)) continue;
            const key = `${report.reportId}/${report.stage}`;
            const what = {
              kind: "report_waiting",
              id: report.reportId,
            } as const;
            if (report.tried || tried.has(key)) {
              yield* giveUp(place, what, report.reason);
              continue;
            }
            tried.add(key);
            if (!(yield* reports.tryOnceMore(place.targetId, report.reportId)))
              yield* giveUp(place, what, report.reason);
          }
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "what could not be checked was not looked at again; the next signal or start does",
            { ...place, cause },
          ),
        ),
      );

  return YoloMode.of({
    turnOn,
    turnOff,
    check,
    checkWaiting,
    fallbackProblem: (settings) =>
      Effect.map(stateOf(settings), (state) =>
        state._tag === "ready"
          ? undefined
          : state._tag === "none"
            ? "it has none"
            : state.why,
      ),
  });
});

/** For a layer that takes the service optionally: nothing is checked without it. */
export const yoloModeOption = Effect.map(
  Effect.serviceOption(YoloMode),
  Option.getOrUndefined,
);
