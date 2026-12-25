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
  roundStoppedByServer,
  roundTriggerWords,
  stageNotNeeded,
  type HarnessInstanceView,
  type IntentView,
  type PlanRoundView,
  type RoundDraftView,
  type RoundNarration,
  type RoundStageView,
  type StageBriefingView,
} from "@bit/contracts";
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
        stage.kind === "main" && this.panel === "drafts"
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

/** "Butler", "Challenger 2", "Main agent". */
export const stageLabel = (stage: Pick<RoundStageView, "kind" | "stage">) =>
  stage.kind === "main"
    ? "Main agent"
    : stage.kind === "butler"
      ? "Butler"
      : `Challenger ${String(stage.stage)}`;

/**
 * The panels beside a stage. A challenger saves drafts, the main agent promotes them; the
 * butler (surface tree ST3b-1) does neither — it steers, stops and resolves notes — so it
 * has its transcript and what it was sent, and no third panel to be empty in.
 */
export const stagePanels = (
  stage: Pick<RoundStageView, "kind"> | undefined,
): readonly StagePanel[] =>
  stage?.kind === "main"
    ? ["transcript", "promoted", "briefing"]
    : stage?.kind === "butler"
      ? ["transcript", "briefing"]
      : ["transcript", "drafts", "briefing"];

/** The chain's stages: every stage but the butler, which runs before the chain. */
export const chainStages = <S extends Pick<RoundStageView, "kind">>(
  stages: readonly S[],
): readonly S[] => stages.filter((stage) => stage.kind !== "butler");

/**
 * A stage's status as a word, telling a stage this server's stop cut from one the operator's
 * Stop round did (goal port P4).
 */
export const stageWord = (
  stage: Pick<RoundStageView, "status" | "failure">,
): string =>
  stage.status === "interrupted" && stage.failure === STAGE_STOPPED_BY_SERVER
    ? "cut by a server stop"
    : // A butler with an empty inbox (surface tree ST3b-1): skipped, and nothing failed.
      stageNotNeeded(stage)
      ? "skipped · nothing to do"
      : stageStatusWord(stage.status);

/**
 * How a round stands or ended, in a word: the round menu's chip and the heading's lead. A
 * round a server stop cut is not "stopped", which is what Stop round reads as.
 */
export const roundEndWord = (round: PlanRoundView): string => {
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
    return pillText(resolvePill(stage.requested, harnesses, stage.kind));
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
      stage.kind,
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
        : running.kind === "butler"
          ? "Butler"
          : `${stageLabel(running)} of ${String(chainStages(round.stages).length)}`;
    return `${at} · ${
      round.intentsAdded === 0
        ? "nothing promoted yet"
        : `${String(round.intentsAdded)} promoted so far`
    }`;
  }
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
  return `${promoted}${closed}`;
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
  const failed = skipped === 0 ? "" : ` · ${String(skipped)} skipped`;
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
