/**
 * The Planner tab's own state (goal-loop slice 4a, A9 H3/H3b): which stage of the open round
 * (`app.openRoundId`) is selected, which panel is open, and what the server answered for them.
 *
 * The rounds themselves are the app's (`app.planRounds`, re-read while one runs); this holds
 * only what one selected stage needs — its drafts, its stored message and its transcript —
 * each keyed by what it was read for, so an answer that lands after the selection moved is
 * never shown under the wrong stage.
 */
import {
  STAGE_STOPPED_BY_SERVER,
  catalogueEntryOf,
  isDeclinedProposal,
  isSideQuest,
  isWithdrawal,
  refusalWords,
  roundStopHeadline,
  roundStoppedByServer,
  roundTriggerWords,
  STAGE_BUTLER_PAUSED_GOAL,
  stageNotNeeded,
  stageRole,
  type HarnessInstanceView,
  type IntentView,
  type PlanRoundView,
  type RoundDraftView,
  type RoundNarration,
  type RoundStageView,
  type StageBriefingView,
} from "@bit/contracts";
import { dispositionLabel } from "./goalFormat";
import { pillText, resolvePill } from "./modelPill";

import type { App } from "./app.svelte";

/** The panels beside a stage: H3's Transcript / Drafts / Briefing, H3b's Promoted. */
export type StagePanel = "transcript" | "drafts" | "briefing" | "promoted";

/** What the server said, or why there is nothing to show. */
type Loaded<A> =
  | { readonly key: string; readonly state: "loading" }
  | { readonly key: string; readonly state: "ready"; readonly value: A }
  | { readonly key: string; readonly state: "failed"; readonly detail: string };

const detailOf = (error: unknown, fallback: string): string => {
  const detail = (error as { readonly detail?: unknown }).detail;
  return typeof detail === "string" && detail !== "" ? detail : fallback;
};

export interface RoundDrafts {
  readonly drafts: readonly RoundDraftView[];
  readonly promoted: readonly IntentView[];
}

export class PlannerView {
  /** What was picked, and in which round: another round starts on its own defaults. */
  #picked = $state<{
    readonly roundId: string;
    readonly stage: number | undefined;
    readonly panel: StagePanel;
  }>({ roundId: "", stage: undefined, panel: "transcript" });
  drafts = $state<Loaded<RoundDrafts> | undefined>(undefined);
  briefing = $state<Loaded<StageBriefingView> | undefined>(undefined);
  narration = $state<Loaded<RoundNarration> | undefined>(undefined);

  readonly #appOf: () => App;

  /** Takes the app as a getter, so a component's props stay reactive. */
  constructor(appOf: () => App) {
    this.#appOf = appOf;
  }

  #here() {
    const { openRoundId } = this.#appOf();
    return this.#picked.roundId === openRoundId
      ? this.#picked
      : {
          roundId: openRoundId,
          stage: undefined,
          panel: "transcript" as const,
        };
  }

  /** The stage picked in the stepper; `undefined` follows the running one, else the last. */
  get stage(): number | undefined {
    return this.#here().stage;
  }
  set stage(stage: number | undefined) {
    this.#picked = { ...this.#here(), stage };
  }
  get panel(): StagePanel {
    return this.#here().panel;
  }
  set panel(panel: StagePanel) {
    this.#picked = { ...this.#here(), panel };
  }

  /** Picks a stage; a stage's own panels differ, so an unavailable one falls back. */
  pickStage(stage: RoundStageView): void {
    this.stage = stage.stage;
    if (!stagePanels(stage).includes(this.panel))
      this.panel =
        plansRound(stage) && this.panel === "drafts"
          ? "promoted"
          : stage.kind === "challenger" && this.panel === "promoted"
            ? "drafts"
            : "transcript";
  }

  /** Reads one round's drafts and what its main agent promoted or closed. */
  async loadDrafts(roundId: string): Promise<void> {
    const app = this.#appOf();
    const key = roundId;
    if (this.drafts?.key !== key) this.drafts = { key, state: "loading" };
    const call = await app.client.roundDrafts(
      app.serverUrl,
      app.viewTargetId,
      app.openGoalId,
      roundId,
    );
    if (this.drafts?.key !== key) return;
    this.drafts =
      call._tag === "Ok"
        ? {
            key,
            state: "ready",
            value: { drafts: call.value.drafts, promoted: call.value.promoted },
          }
        : {
            key,
            state: "failed",
            detail:
              call._tag === "Unreachable"
                ? "No server answered at this address."
                : detailOf(
                    call.error,
                    "This round's drafts could not be read.",
                  ),
          };
  }

  /** Reads the exact message one stage was sent. */
  async loadBriefing(roundId: string, stage: number): Promise<void> {
    const app = this.#appOf();
    const key = `${roundId}:${String(stage)}`;
    if (this.briefing?.key !== key) this.briefing = { key, state: "loading" };
    const call = await app.client.stageBriefing(
      app.serverUrl,
      app.viewTargetId,
      app.openGoalId,
      roundId,
      stage,
    );
    if (this.briefing?.key !== key) return;
    this.briefing =
      call._tag === "Ok"
        ? { key, state: "ready", value: call.value }
        : {
            key,
            state: "failed",
            detail:
              call._tag === "Unreachable"
                ? "No server answered at this address."
                : detailOf(
                    call.error,
                    "This stage's briefing could not be read.",
                  ),
          };
  }

  /** Reads one stage's transcript from its harness session. */
  async loadNarration(roundId: string, stage: number): Promise<void> {
    const app = this.#appOf();
    const key = `${roundId}:${String(stage)}`;
    if (this.narration?.key !== key) this.narration = { key, state: "loading" };
    const call = await app.client.stageNarration(
      app.serverUrl,
      app.viewTargetId,
      app.openGoalId,
      roundId,
      stage,
    );
    if (this.narration?.key !== key) return;
    this.narration =
      call._tag === "Ok"
        ? { key, state: "ready", value: call.value }
        : {
            key,
            state: "failed",
            detail:
              call._tag === "Unreachable"
                ? "No server answered at this address."
                : detailOf(
                    call.error,
                    "This stage's transcript could not be read.",
                  ),
          };
  }
}

/* ── The words ─────────────────────────────────────────────────────────────── */

type StageAt = Pick<RoundStageView, "kind" | "stage">;

/** Whether a stage plans the round: the main agent, or its fallback (round fallback1). */
export const plansRound = (stage: Pick<RoundStageView, "kind">): boolean =>
  stage.kind === "main" || stage.kind === "fallback";

/** The planning stage an evaluator reads: the one just before it. */
const judgedBy = <S extends StageAt>(
  evaluator: StageAt,
  stages: readonly S[],
): S | undefined =>
  stages.findLast((each) => each.stage < evaluator.stage && plansRound(each));

/** "Butler", "Challenger 2", "Main agent", "Fallback main agent", "Evaluator". */
export const stageLabel = (
  stage: StageAt,
  stages: readonly StageAt[] = [],
): string => {
  switch (stage.kind) {
    case "main":
      return "Main agent";
    case "butler":
      return "Butler";
    case "fallback":
      return "Fallback main agent";
    case "evaluator":
      return judgedBy(stage, stages)?.kind === "fallback"
        ? "Fallback's evaluator"
        : "Evaluator";
    case "challenger":
      return `Challenger ${String(stage.stage)}`;
  }
};

/**
 * The stages the stepper draws. The stages after the main agent (round fallback1) are there
 * for a refusal: each shows once it began, or was to begin and could not. In a round where
 * nothing was refused that is the evaluator alone.
 */
export const shownStages = (
  stages: readonly RoundStageView[],
): readonly RoundStageView[] =>
  stages.filter(
    (stage) =>
      (stage.kind !== "evaluator" && stage.kind !== "fallback") ||
      (stage.status !== "waiting" &&
        stage.status !== "not_run" &&
        !stageNotNeeded(stage)),
  );

/** The stage a round opens on: the one running, else the agent that planned it last. */
export const defaultStage = (
  shown: readonly RoundStageView[],
): RoundStageView | undefined =>
  shown.find((stage) => stage.status === "running") ??
  // A butler that paused the goal: no agent planned after it (round savepause1).
  (shown.some((stage) => stage.failure === STAGE_BUTLER_PAUSED_GOAL)
    ? shown.find((stage) => stage.kind === "butler")
    : undefined) ??
  shown.findLast(plansRound) ??
  shown.at(-1);

/**
 * The panels beside a stage. A challenger saves drafts, the main agent promotes them; the
 * butler (surface tree ST3b-1) does neither — it steers, stops and resolves notes — so it
 * has its transcript and what it was sent, and no third panel to be empty in. An evaluator
 * neither.
 */
export const stagePanels = (
  stage: Pick<RoundStageView, "kind"> | undefined,
): readonly StagePanel[] =>
  stage !== undefined && plansRound(stage)
    ? ["transcript", "promoted", "briefing"]
    : stage?.kind === "butler" || stage?.kind === "evaluator"
      ? ["transcript", "briefing"]
      : ["transcript", "drafts", "briefing"];

/** The chain's stages: its challengers and its main agent, not what runs before or after. */
export const chainStages = <S extends Pick<RoundStageView, "kind">>(
  stages: readonly S[],
): readonly S[] =>
  stages.filter(
    (stage) => stage.kind === "challenger" || stage.kind === "main",
  );

/**
 * A stage's status as a word, telling a stage this server's stop cut from one the operator's
 * Stop round did (goal port P4). A planning agent that was refused says so in place of
 * "done", and its evaluator says what it found (round fallback1).
 */
export const stageWord = (
  stage: RoundStageView,
  stages: readonly RoundStageView[] = [],
): string => {
  if (
    stage.status === "interrupted" &&
    stage.failure === STAGE_STOPPED_BY_SERVER
  )
    return "cut by a server stop";
  // A butler with an empty inbox (surface tree ST3b-1): skipped, and nothing failed.
  if (stage.failure === STAGE_BUTLER_PAUSED_GOAL)
    return "not run · the butler paused the goal";
  if (stageNotNeeded(stage)) return "skipped · nothing to do";
  if (stage.kind === "evaluator" && stage.status === "done")
    return judgedBy(stage, stages)?.check?.answer === "refused"
      ? "found a refusal"
      : "done · nothing refused";
  if (stoppedUnchecked(stage)) return "stopped by a safety filter";
  if (stage.check?.answer === "refused")
    switch (stage.check.by) {
      case "filter":
        return "stopped by a safety filter";
      case "model":
        return "refused";
      case "no_end":
        return "recorded no end";
      default:
        return stageStatusWord(stage.status);
    }
  return stage.check?.answer === "not_checked"
    ? `${stageStatusWord(stage.status)} · not checked`
    : stageStatusWord(stage.status);
};

/**
 * A planning agent a safety filter stopped in a round without a fallback main agent: nobody
 * looks at its run there, so its row has the stop and no check. One the operator or a server
 * stop cut keeps its own word.
 */
const stoppedUnchecked = (stage: RoundStageView): boolean =>
  plansRound(stage) &&
  stage.check === null &&
  stage.safetyStops.length > 0 &&
  (stage.status === "done" || stage.status === "skipped");

/** Whether a stage is over and its agent did not do its work, whatever its status says. */
export const stageRefused = (stage: RoundStageView): boolean =>
  stage.check?.answer === "refused" || stoppedUnchecked(stage);

/** What was found of a planning agent's run, for the top of its transcript. */
export interface CheckNote {
  readonly line: string;
  /** Its own words, or the provider's; "" for none. */
  readonly quote: string;
  /** The end it recorded that did not take effect; "" for none. */
  readonly end: string;
}

/** An end that did not take effect: its first words, for `objective_met` ends no goal here. */
const heldEnd = (stage: RoundStageView): string =>
  stage.recordedEnd === null
    ? ""
    : `It recorded “${dispositionLabel(stage.recordedEnd.disposition).split(" — ")[0] ?? ""}”, which did not take effect: ${stage.recordedEnd.rationale}`;

/**
 * {@link CheckNote} for a stage that was refused, could not be checked, or recorded an end
 * nobody looked at before the round was over; `undefined` for any other, whose end stands
 * and needs no word.
 */
export const checkNote = (
  stage: RoundStageView,
  live: boolean,
): CheckNote | undefined => {
  const { check, recordedEnd } = stage;
  if (stoppedUnchecked(stage))
    return {
      line: `Refused: ${refusalWords("filter")}: ${(stage.safetyStops.at(-1)?.words ?? "").trim().replace(/[.\s]+$/u, "")}.`,
      quote: "",
      end: "",
    };
  if (check === null)
    return recordedEnd === null || live
      ? undefined
      : {
          line: "The round was over before anybody looked at this run.",
          quote: "",
          end: heldEnd(stage),
        };
  if (check.answer === "not_refused") return undefined;
  const words = check.words.trim().replace(/[.\s]+$/u, "");
  const said = words === "" ? "" : `: ${words}`;
  if (check.answer === "not_checked")
    return {
      line: `Not checked: bit could not find out whether its model refused anything${said}. What it recorded stands, and the round does not count toward Not met.`,
      quote: "",
      end: "",
    };
  return {
    line: `Refused: ${refusalWords(check.by ?? "model")}${said}.`,
    quote: check.quote ?? "",
    end: heldEnd(stage),
  };
};

/** What a round says over its stages when a planning agent was refused or not checked. */
export const roundCheckLine = (round: PlanRoundView): string => {
  if (round.stopped !== null)
    // Without a fallback the end an agent recorded after the stop is the round's.
    return round.disposition === null
      ? `${roundStopHeadline(round.stopped)}. No agent planned this round to its end; it does not count toward Not met. What was created before stays.`
      : `${roundStopHeadline(round.stopped)}. The ${stageLabel(round.stopped).toLowerCase()} went on after it and recorded the end below, so something may be missing. The round does not count toward Not met.`;
  const main = round.stages.find((stage) => stage.kind === "main");
  const fallback = round.stages.find((stage) => stage.kind === "fallback");
  if (main === undefined || fallback === undefined) return "";
  if (stageRefused(main)) {
    const why = refusalWords(main.check?.by ?? "model");
    if (stageRefused(fallback))
      return `The main agent was refused (${why}), and so was the fallback main agent (${refusalWords(fallback.check?.by ?? "model")}). No agent planned this round to its end.`;
    switch (fallback.status) {
      case "running":
        return `The main agent was refused (${why}). The fallback main agent is planning the round.`;
      case "done":
        return `The main agent was refused (${why}). The fallback main agent planned the round.`;
      case "skipped":
        return stageNotNeeded(fallback)
          ? ""
          : `The main agent was refused (${why}), and the fallback main agent could not take over.`;
      default:
        return "";
    }
  }
  return round.notChecked
    ? "Not checked: bit could not find out whether the main agent's model refused anything. The round neither counts toward Not met nor starts the count again."
    : "";
};

/**
 * How a round stands or ended, in a word: the round menu's chip and the heading's lead. A
 * round a server stop cut is not "stopped", which is what Stop round reads as.
 */
export const roundEndWord = (round: PlanRoundView): string => {
  if (round.stopped !== null)
    return roundStopHeadline(round.stopped).toLowerCase();
  switch (round.status) {
    case "running":
      return "running";
    case "settled":
      return "settled";
    case "uncertain":
      return "uncertain";
    case "interrupted":
      return roundStoppedByServer(round) ? "server stopped" : "stopped";
  }
};

/** A stage's status as a word. */
export const stageStatusWord = (status: RoundStageView["status"]): string => {
  switch (status) {
    case "waiting":
      return "waiting";
    case "running":
      return "running";
    case "done":
      return "done";
    case "skipped":
      return "skipped after a failure";
    case "interrupted":
      return "stopped";
    case "not_run":
      return "not run";
  }
};

/**
 * What a stage ran on, else what it asked for, as its pill reads: `instance › model ›
 * thinking` in the words the rest of the app uses — the instance's name, the model's label
 * (follow-ups A), the level's label (goal port P3). The row records the model as provenance
 * (`provider` + `model`); Pi's catalogue spells it `provider/model`, so that spelling is
 * tried where the bare one is not listed.
 */
export const stageModel = (
  stage: RoundStageView,
  harnesses: readonly HarnessInstanceView[] = [],
): string => {
  const ran = stage.ran;
  if (ran === null)
    return pillText(
      resolvePill(stage.requested, harnesses, stageRole(stage.kind)),
    );
  const models = harnesses.find(
    (entry) => entry.instanceId === ran.instanceId,
  )?.models;
  const spelled = `${ran.providerId}/${ran.modelId}`;
  const model =
    catalogueEntryOf(models, ran.modelId) === undefined &&
    catalogueEntryOf(models, spelled) !== undefined
      ? spelled
      : ran.modelId;
  return pillText(
    resolvePill(
      { harness: ran.instanceId, model, thinking: ran.thinking },
      harnesses,
      stageRole(stage.kind),
    ),
  );
};

/**
 * The marker over a stage's transcript: what it was given (H3). "Challenger 2 · fresh
 * session · input: the briefing + Challenger 1's drafts (3)".
 *
 * A stage that opened says what it was given, as recorded. One that has not opened yet —
 * waiting, skipped, not reached — has nothing recorded, so the figures are what the stages
 * before it saved (fix 1, L1): "which saved no drafts" only when they really saved none.
 */
export const stageMarker = (
  stage: RoundStageView,
  stages: readonly RoundStageView[] = [],
): string => {
  // The butler is handed its inbox, never the briefing or a draft (surface tree ST3b-1).
  if (stage.kind === "butler")
    return stageNotNeeded(stage)
      ? "Butler · no session: nothing to do"
      : "Butler · fresh session · input: its inbox — the workers running now and your unresolved notes";
  if (stage.kind === "evaluator")
    return `${stageLabel(stage, stages)} · fresh session · input: the ${
      judgedBy(stage, stages)?.kind === "fallback" ? "fallback " : ""
    }main agent's whole transcript, and nothing else`;
  if (stage.kind === "fallback")
    return "Fallback main agent · fresh session · input: the main agent's task as it stood then, what was refused, and what the main agent wrote and recorded";
  const before = stages.filter((each) => each.stage < stage.stage);
  const opened =
    stage.startedAt !== null &&
    stage.status !== "waiting" &&
    stage.status !== "not_run";
  const drafts = opened
    ? stage.given.drafts
    : before.reduce((sum, each) => sum + each.drafts, 0);
  const suggestions = opened
    ? stage.given.suggestions
    : before.reduce((sum, each) => sum + each.suggestions, 0);
  const given =
    stage.stage === 1
      ? "the briefing"
      : drafts === 0 && suggestions === 0
        ? `the briefing + ${earlier(stage.stage)}, which saved no drafts`
        : `the briefing + ${earlier(stage.stage)}'s drafts (${String(drafts)})${
            suggestions === 0 ? "" : ` and suggestions (${String(suggestions)})`
          }`;
  return `${stageLabel(stage)} · fresh session · input: ${given}`;
};

const earlier = (stage: number): string =>
  stage === 2 ? "Challenger 1" : `Challengers 1–${String(stage - 1)}`;

/** The round list's second line (H3): where a round stands. */
export const roundProgress = (round: PlanRoundView): string => {
  if (round.status === "running") {
    const running = round.stages.find((stage) => stage.status === "running");
    // "Challenger 2 of 3" counts the chain; the butler is before it, and is said alone.
    const at =
      running === undefined
        ? "between stages"
        : running.kind !== "challenger" && running.kind !== "main"
          ? stageLabel(running, round.stages)
          : `${stageLabel(running)} of ${String(chainStages(round.stages).length)}`;
    return `${at} · ${
      round.intentsAdded === 0
        ? "nothing promoted yet"
        : `${String(round.intentsAdded)} promoted so far`
    }`;
  }
  if (round.stopped !== null && round.disposition === null)
    return `Planned by nobody · ${String(round.intentsAdded)} promoted`;
  // Found nothing new while work was still in flight (slice 6c decision 2): it neither
  // counted nor reset the streak.
  if (round.nothingNew === true && round.nothingNewInFlight)
    return `Nothing new, work still in flight · ${String(round.nothingNewStreak)} of ${String(round.notMetAfter ?? 0)} toward Not met`;
  if (round.nothingNew === true)
    return `Nothing new · ${String(round.nothingNewStreak)} of ${String(round.notMetAfter ?? 0)} toward Not met`;
  const promoted = `${String(round.intentsAdded)} of ${String(round.budget)} promoted`;
  const closed = round.closed === 0 ? "" : ` · ${String(round.closed)} closed`;
  if (round.status === "interrupted")
    return `${roundStoppedByServer(round) ? "Server stopped" : "Stopped"} · ${promoted}${closed}`;
  if (round.status === "uncertain")
    return `Ended without a definite outcome · ${promoted}`;
  const paused =
    round.disposition === "goal_paused"
      ? `${dispositionLabel(round.disposition)} · `
      : "";
  return `${paused}${promoted}${closed}${round.notChecked ? " · not checked" : ""}`;
};

/**
 * What stands before the reason of a round that recorded a pause of its goal (round
 * savepause1): that it paused it, or that the operator or a safety filter stopped the round
 * first, so that it did not. Empty for any other round.
 */
export const roundPauseWords = (round: PlanRoundView): string => {
  if (round.disposition !== "goal_paused") return "";
  if (round.status === "running") return "It pauses the goal when it is over";
  if (round.stopped !== null)
    return "It meant to pause the goal, but a safety filter had stopped it, so the goal went on";
  if (round.status === "interrupted" && !roundStoppedByServer(round))
    return "It meant to pause the goal, but you stopped the round, so the goal went on";
  return dispositionLabel(round.disposition);
};

/**
 * What started a round, as the round list says it (slice 6c, A9 H3): "Plan next", "The goal
 * agent", "Heartbeat", "Intent completed · int_…". Empty for a round from before rounds
 * recorded it.
 */
export const roundStartedBy = (round: PlanRoundView): string => {
  if (round.startedBy === null) return "";
  const words = roundTriggerWords(round.startedBy);
  return round.startedBy === "intent_completed" && round.startedFor.length > 0
    ? `${words} · ${round.startedFor.join(", ")}`
    : words;
};

/**
 * "5 stages · 1 skipped", "main agent only" — and "butler + 5 stages" or "butler + main
 * agent" when the round's butler had something to do (surface tree ST3b-1). The count is the chain's. A butler with
 * an empty inbox is not said at all, and is never one of the "skipped": nothing failed.
 */
export const roundShape = (round: PlanRoundView): string => {
  const chain = chainStages(round.stages);
  const butler = round.stages.find((stage) => stage.kind === "butler");
  const lead =
    butler === undefined || stageNotNeeded(butler) ? "" : "butler + ";
  const skipped = round.stages.filter(
    (stage) => stage.status === "skipped" && !stageNotNeeded(stage),
  ).length;
  const failed = `${
    round.stages.some(
      (stage) => stage.kind === "fallback" && stage.startedAt !== null,
    )
      ? " + fallback"
      : ""
  }${skipped === 0 ? "" : ` · ${String(skipped)} skipped`}`;
  if (chain.length <= 1)
    return `${lead === "" ? "main agent only" : "butler + main agent"}${failed}`;
  return `${lead}${String(chain.length)} stages${failed}`;
};

/**
 * A promoted intent's chip (H3b). A side-quest (findings loop F8b fix 1, RV-L4) was
 * proposed, not promoted: it says so, waiting for you while it waits.
 */
export const promotedChip = (intent: IntentView): string => {
  if (
    intent.status === "closed_by_planner" &&
    intent.closure !== null &&
    isWithdrawal(intent.closure)
  )
    // Why is said under the question: a long chip squeezes it (review 1, L2).
    return "Closed by planner · withdrawn";
  if (intent.status === "closed_by_planner")
    return `Closed by planner · cites attempt${intent.closure?.attemptIds.length === 1 ? "" : "s"} ${intent.closure?.attemptIds.join(", ") ?? ""}`;
  if (isSideQuest(intent))
    return intent.status === "proposed"
      ? "Proposed as a side-quest · waiting for you"
      : isDeclinedProposal(intent)
        ? "Proposed as a side-quest · declined"
        : "Proposed as a side-quest";
  if (intent.status === "proposed") return "Promoted · needs your approval";
  return "Promoted";
};
