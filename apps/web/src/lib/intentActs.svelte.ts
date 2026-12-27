/**
 * What the operator can do with an intent, for its row's ⋯ menu on the Intents tab and for the
 * buttons of its own page (A20): the same actions, in the same words, by the same dialogs.
 */
import { tick, untrack } from "svelte";

import type { GoalStatus, IntentView } from "@bit/contracts";

import { ATTEMPT_FOCUS_MS, type App } from "./app.svelte";
import {
  PARKED_NO_START,
  intentActionLabel,
  intentActions,
  resumableAttempt,
  resumeWorkerIndex,
  type IntentAction,
} from "./goalFormat";
import { applyPlace, type Place } from "./place";

/** One action as a menu or a button offers it. */
export interface IntentAct {
  readonly id: IntentAction;
  readonly label: string;
  /** Shown, off, with why. */
  readonly disabled?: boolean;
  readonly hint?: string;
  readonly title?: string;
}

/** Whether the open goal is running or paused: only then do its intents take an action. */
export const goalTakesActions = (
  app: App,
  status: GoalStatus | undefined = app.openGoalView?.status,
): boolean => status === "running" || status === "paused";

/** What the intent is eligible for now, as the server would accept it. */
export const intentActs = (
  app: App,
  intent: IntentView,
  /** Its goal's status; the open goal's, unless the list is of several goals' intents. */
  status: GoalStatus | undefined = app.openGoalView?.status,
): readonly IntentAct[] => {
  const resumable = resumableAttempt(intent);
  const running = status === "running";
  return [
    ...intentActions(
      intent.status,
      running,
      goalTakesActions(app, status),
      resumable !== undefined,
    ).map((action) => ({
      id: action,
      label: intentActionLabel(
        action,
        resumeWorkerIndex(intent, resumable),
        intent.status,
      ),
    })),
    // Parked (findings loop F6c §8): Run is shown, off, with why — a second worker would
    // work the same claim twice.
    ...(intent.parked !== undefined && running
      ? [
          {
            id: "run" as const,
            label: intentActionLabel("run"),
            disabled: true,
            hint: PARKED_NO_START,
            title: PARKED_NO_START,
          },
        ]
      : []),
  ];
};

/**
 * Does one (H4e): approve and reopen move the intent, the rest open a dialog or its worker.
 * `moved` runs once a move is drawn: the control pressed is gone with the status that offered
 * it, and focus must not fall to the page.
 */
export const actOnIntent = async (
  app: App,
  intent: IntentView,
  action: IntentAction,
  moved: () => void,
): Promise<void> => {
  const intentId = intent.intentId;
  switch (action) {
    case "approve":
    case "reopen":
      await app.moveIntent(intentId, action);
      await tick();
      moved();
      return;
    case "run":
      app.chooseRun(intentId);
      return;
    case "resume": {
      const from = resumableAttempt(intent);
      if (from !== undefined)
        app.openIntentDialog({
          kind: "resume",
          intentId,
          attemptId: from.attemptId,
        });
      return;
    }
    case "reject":
      app.openIntentDialog({ kind: "reject", intentId });
      return;
    case "suggest":
      app.openIntentDialog({ kind: "suggest", intentId });
      return;
    case "open_worker":
      // Its running attempt's transcript page: the worker's conversation, read-only.
      if (intent.claimedByAttemptId !== null)
        void applyPlace(app, {
          kind: "attempt",
          targetId: app.viewTargetId,
          attemptId: intent.claimedByAttemptId,
          goalId: app.openGoalId,
          intentId,
        });
      return;
    case "stop":
      if (intent.claimedByAttemptId !== null)
        app.openIntentDialog({
          kind: "stop",
          intentId,
          attemptId: intent.claimedByAttemptId,
        });
      return;
  }
};

/** An attempt's transcript, under its goal and the intent it ran under (bug-forge C3, A12). */
export const transcriptPlace = (
  app: App,
  attemptId: string,
  /** `undefined` for an attempt of an intent this goal does not list. */
  intentId: string | undefined,
): Place => ({
  kind: "attempt",
  targetId: app.viewTargetId,
  attemptId,
  ...(intentId === undefined ? {} : { goalId: app.openGoalId, intentId }),
});

/** An intent's own page (A20), under the open goal. */
export const intentPlace = (app: App, intentId: string): Place => ({
  kind: "intent",
  targetId: app.viewTargetId,
  goalId: app.openGoalId,
  intentId,
});

/**
 * Reads the goal's observations for an intent on screen: when it is opened, and again when its
 * count of them moves. Also for the words of the open question it answers. Called while a
 * component is set up.
 */
export const readObservationsOf = (
  appOf: () => App,
  intentOf: () => IntentView | undefined,
): void => {
  const total = $derived(
    (intentOf()?.attemptList ?? []).reduce(
      (sum, attempt) => sum + attempt.observationCount,
      0,
    ),
  );
  const asks = $derived((intentOf()?.addressesDimension ?? null) !== null);
  $effect(() => {
    const app = appOf();
    const goalId = app.openGoalId;
    if (goalId === "" || (total === 0 && !asks)) return;
    untrack(() => void app.loadGoalObservations(goalId));
  });
};

/**
 * After Stop worker… (fix 2, L-1): the control that was pressed is gone with the stop, so once
 * the intent is no longer claimed, focus goes to the stopped attempt's ⋯ menu where its
 * attempts are drawn — the menu that now offers Resume (H4g) — else to `fallback`; never the
 * page. Called while a component is set up.
 */
export const focusAfterStop = (
  appOf: () => App,
  find: (intentId: string) => {
    readonly attempts: ParentNode | null;
    readonly fallback: HTMLElement | null | undefined;
  },
): void => {
  $effect(() => {
    const app = appOf();
    const want = app.stopFocus;
    if (want === null) return;
    if (Date.now() - want.at > ATTEMPT_FOCUS_MS) {
      app.stopFocus = null;
      return;
    }
    const intent = app.intents.find((each) => each.intentId === want.intentId);
    if (intent === undefined || intent.status === "claimed") return;
    void tick().then(() => {
      const { attempts, fallback } = find(want.intentId);
      const node =
        attempts?.querySelector<HTMLElement>("li.attempt .attempt-menu") ??
        fallback;
      if (node === null || node === undefined) return;
      node.focus();
      if (app.stopFocus === want) app.stopFocus = null;
    });
  });
};

/** What a row can be asked to do: an intent's own action, or the way on for a check. */
export type RowActionId = IntentAction | "retriage" | "rerun";

/** A decision button on a row of the Intents table (round intentgroups). */
export interface RowButton {
  readonly id: RowActionId;
  readonly label: string;
  /** The claim or the report it acts on; absent for the intent itself. */
  readonly subjectId?: string;
  /** Its call is with the server, or what it started is not on the page yet. */
  readonly busy: boolean;
  /** Another call of its kind is with the server. */
  readonly disabled: boolean;
}

/**
 * The buttons of what the intent waits on the operator for: both answers to a proposal, the
 * main action of anything else. Of several, the longest wait that has a button.
 */
export const intentButtons = (
  app: App,
  intent: IntentView,
  acts: readonly IntentAct[],
): readonly RowButton[] => {
  const own = (...ids: readonly IntentAction[]): readonly RowButton[] =>
    acts
      .filter((act) => ids.includes(act.id) && act.disabled !== true)
      .map(({ id, label }) => ({
        id,
        label,
        busy: id === "approve" && app.intentMovingId === intent.intentId,
        disabled: app.intentMovingId !== "",
      }));
  for (const need of intent.needsYou ?? []) {
    const buttons = ((): readonly RowButton[] => {
      switch (need.kind) {
        case "approval":
        case "side_quest":
          return own("approve", "reject");
        case "outcome_unknown":
        case "paused_for_you":
          return own("run", "resume");
        case "triage_pending": {
          const triage = (intent.triagePending ?? []).find(
            (each) => each.triageId === need.subjectId,
          );
          if (triage === undefined) return [];
          return [
            {
              id: "retriage",
              label: "Re-triage",
              subjectId: need.subjectId,
              busy:
                app.triage.busy === need.subjectId ||
                app.triage.checking(triage),
              disabled: app.triage.busy !== "",
            },
          ];
        }
        case "report_waiting": {
          const report = (intent.reportsWaiting ?? []).find(
            (each) => each.reportId === need.subjectId,
          );
          if (report === undefined) return [];
          return [
            {
              id: "rerun",
              label:
                report.stage === "triage" ? "Re-run triage" : "Re-run review",
              subjectId: need.subjectId,
              busy: app.reports.busy === need.subjectId,
              disabled: app.reports.busy !== "",
            },
          ];
        }
        // The goal's chat asks the first two; the last two are under no intent.
        case "planner_question":
        case "critical_action":
        case "round_stopped":
        case "goal_paused":
          return [];
      }
    })();
    if (buttons.length > 0) return buttons;
  }
  return [];
};
