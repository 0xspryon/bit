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
  GOAL_PAUSER_WORDS,
  STAGE_BUTLER_STOPPED,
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
import { durationLabel } from "./chat";
import { resolvePill, type ResolvedPill } from "./modelPill";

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
      : `${roundStopHeadline(round.stopped)}. The ${stageLabel(round.stopped).toLowerCase()} went on after it and recorded how the round ended, so something may be missing. The round does not count toward Not met.`;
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

/* ── An agent of the round, in the strip and in its details (A25) ──────────── */

export type AgentMarkKind =
  | "waiting"
  | "running"
  | "done"
  | "skipped"
  | "failed"
  | "not_run"
  | "interrupted"
  | "refused"
  | "unchecked";

/** An agent's status: its mark, its word, and whether the word stands in the row too. */
export interface AgentStatus {
  readonly mark: AgentMarkKind;
  readonly word: string;
  /** Failed, refused, stopped by a filter, not checked: the ones to notice. */
  readonly loud: boolean;
}

/**
 * How an agent stands (A25 S17). Four words are said in the row, because those are the ones
 * to notice; the rest are a mark there and a word in the details.
 */
export const agentStatus = (stage: RoundStageView): AgentStatus => {
  const quiet = (mark: AgentMarkKind, word: string): AgentStatus => ({
    mark,
    word,
    loud: false,
  });
  const loud = (mark: AgentMarkKind, word: string): AgentStatus => ({
    mark,
    word,
    loud: true,
  });
  if (stoppedUnchecked(stage))
    return loud("refused", "stopped by a safety filter");
  if (stage.check?.answer === "refused")
    switch (stage.check.by) {
      case "filter":
        return loud("refused", "stopped by a safety filter");
      case "model":
        return loud("refused", "refused");
      case "no_end":
        return loud("failed", "recorded no end");
      default:
        return loud("failed", "failed");
    }
  if (stage.check?.answer === "not_checked")
    return loud("unchecked", "not checked");
  switch (stage.status) {
    case "waiting":
      return quiet("waiting", "waiting");
    case "running":
      return quiet("running", "running");
    case "done":
      return quiet("done", "done");
    case "interrupted":
      return quiet(
        "interrupted",
        stage.failure === STAGE_STOPPED_BY_SERVER
          ? "cut by a server stop"
          : "stopped",
      );
    case "not_run":
      return quiet("not_run", "not run");
    case "skipped":
      return stage.failure === STAGE_BUTLER_PAUSED_GOAL
        ? quiet("not_run", "not run")
        : stageNotNeeded(stage)
          ? quiet("skipped", "skipped")
          : loud("failed", "failed");
  }
};

const count = (many: number, one: string): string =>
  `${String(many)} ${one}${many === 1 ? "" : "s"}`;

/** What an agent saved: "2 drafts, 1 suggestion"; "" for nothing. */
const saved = (drafts: number, suggestions: number): string =>
  [
    drafts === 0 ? "" : count(drafts, "draft"),
    suggestions === 0 ? "" : count(suggestions, "suggestion"),
  ]
    .filter((each) => each !== "")
    .join(", ");

/** The line under an agent's name in its details: how long, how much, or why not. */
export const agentReason = (
  stage: RoundStageView,
  stages: readonly RoundStageView[],
  live: boolean,
  now: number,
): string => {
  const found = plansRound(stage) ? checkNote(stage, live) : undefined;
  if (found !== undefined) return found.line;
  const because = (stage.failure ?? "").trim().replace(/[.\s]+$/u, "");
  const took =
    stage.startedAt === null
      ? ""
      : durationLabel(Math.max(0, (stage.endedAt ?? now) - stage.startedAt));
  const parts = (...each: readonly string[]): string =>
    [...each, saved(stage.drafts, stage.suggestions)]
      .filter((part) => part !== "")
      .join(" · ");
  switch (stage.status) {
    case "waiting":
      return "Its turn has not come.";
    case "running":
      return parts("Working", took);
    case "done": {
      const done = parts(took === "" ? "Done" : `Done in ${took}`);
      return stage.kind !== "evaluator"
        ? done
        : `${done} · ${
            judgedBy(stage, stages)?.check?.answer === "refused"
              ? "found a refusal"
              : "nothing refused"
          }`;
    }
    case "interrupted":
      return stage.failure === STAGE_STOPPED_BY_SERVER
        ? "Cut by a server stop."
        : stage.failure === STAGE_BUTLER_STOPPED
          ? "Stopped with Stop butler."
          : "The round was stopped.";
    case "not_run":
      return "The round was over before its turn.";
    case "skipped":
      return stage.failure === STAGE_BUTLER_PAUSED_GOAL
        ? "The butler paused the goal."
        : stageNotNeeded(stage)
          ? "Nothing to do."
          : because === ""
            ? "Skipped because it failed."
            : `Skipped because it failed: ${because}.`;
  }
};

/** One line of an agent's details; `asked` when it ran on something else than was asked for. */
export interface AgentFact {
  readonly label: string;
  readonly value: string;
  readonly asked?: string;
}

/**
 * What a stage ran on, else what it asked for, read as every pill is: the instance's name,
 * the model's label (follow-ups A), the level's label (goal port P3). The row records the
 * model as provenance (`provider` + `model`); Pi's catalogue spells it `provider/model`, so
 * that spelling is tried where the bare one is not listed.
 */
const stagePill = (
  stage: RoundStageView,
  harnesses: readonly HarnessInstanceView[],
): ResolvedPill => {
  const ran = stage.ran;
  if (ran === null)
    return resolvePill(stage.requested, harnesses, stageRole(stage.kind));
  const models = harnesses.find(
    (entry) => entry.instanceId === ran.instanceId,
  )?.models;
  const spelled = `${ran.providerId}/${ran.modelId}`;
  const model =
    catalogueEntryOf(models, ran.modelId) === undefined &&
    catalogueEntryOf(models, spelled) !== undefined
      ? spelled
      : ran.modelId;
  return resolvePill(
    { harness: ran.instanceId, model, thinking: ran.thinking },
    harnesses,
    stageRole(stage.kind),
  );
};

/** What the agent was given beyond the briefing every agent of the round gets. */
const alsoGiven = (
  stage: RoundStageView,
  stages: readonly RoundStageView[],
): string => {
  if (stageNotNeeded(stage)) return "";
  switch (stage.kind) {
    case "butler":
      return "its inbox: the workers running now and your unresolved notes";
    case "evaluator":
      return `the ${judgedBy(stage, stages)?.kind === "fallback" ? "fallback " : ""}main agent's whole transcript, and nothing else`;
    case "fallback":
      return "what was refused, and what the main agent wrote and recorded";
  }
  const before = stages.filter((each) => each.stage < stage.stage);
  // The first to plan has nobody's drafts to read.
  if (!before.some((each) => each.kind === "challenger")) return "";
  // One that has not opened has nothing recorded: what the agents before it saved.
  const opened =
    stage.startedAt !== null &&
    stage.status !== "waiting" &&
    stage.status !== "not_run";
  const given = opened
    ? saved(stage.given.drafts, stage.given.suggestions)
    : saved(
        before.reduce((sum, each) => sum + each.drafts, 0),
        before.reduce((sum, each) => sum + each.suggestions, 0),
      );
  return given === "" ? "no drafts: none were saved" : given;
};

/** The lines of an agent's details (A25 S5, S17). */
export const agentFacts = (
  stage: RoundStageView,
  stages: readonly RoundStageView[],
  harnesses: readonly HarnessInstanceView[] = [],
): readonly AgentFact[] => {
  const pill = stagePill(stage, harnesses);
  const wanted = resolvePill(stage.requested, harnesses, stageRole(stage.kind));
  /** Only what the settings named: a default is nobody's wish, and it moves. */
  const asked = (
    named: string | null,
    ran: string | undefined,
    want: string | undefined,
  ): { readonly asked?: string } =>
    stage.ran === null || named === null || want === undefined || want === ran
      ? {}
      : { asked: want };
  const given = alsoGiven(stage, stages);
  return [
    { label: "Definition", value: stage.definitionId },
    {
      label: "Harness",
      value: pill.harness,
      ...asked(stage.requested.harness, pill.harness, wanted.harness),
    },
    {
      label: "Model",
      value: pill.model === "" ? "No model" : pill.modelName,
      ...asked(stage.requested.model, pill.modelName, wanted.modelName),
    },
    ...(pill.thinkingLabel === undefined
      ? []
      : [
          {
            label: "Thinking",
            value: pill.thinkingLabel,
            ...(stage.ran?.thinking == null
              ? {}
              : asked(
                  stage.requested.thinking,
                  pill.thinkingLabel,
                  wanted.thinkingLabel,
                )),
          },
        ]),
    { label: "Access", value: pill.fullAccess ? "Full access" : "Confined" },
    ...(given === "" ? [] : [{ label: "Also given", value: given }]),
  ];
};

/** A draft's author: "Challenger 2 · challenger-logic", its number alone when it is unknown. */
export const challengerName = (
  stage: number,
  stages: readonly RoundStageView[],
): string => {
  const definition = stages.find((each) => each.stage === stage)?.definitionId;
  return `Challenger ${String(stage)}${definition === undefined ? "" : ` · ${definition}`}`;
};

/* ── The round ────────────────────────────────────────────────────────────── */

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
    return `Planned by nobody · ${String(round.intentsAdded)} promoted${round.pause?.by === "bit" ? " · bit paused the goal" : ""}`;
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
      ? `${round.pause?.tookEffect === true ? dispositionLabel(round.disposition) : "Meant to pause the goal"} · `
      : "";
  return `${paused}${promoted}${closed}${round.notChecked ? " · not checked" : ""}`;
};

/** Who recorded a round's end: its fallback once that took over, else its main agent. */
const plannedBy = (round: PlanRoundView): "fallback" | "main" =>
  round.stages.some(
    (stage) => stage.kind === "fallback" && stage.startedAt !== null,
  )
    ? "fallback"
    : "main";

/** The agents beside the planning one that failed, as a sentence: "Challenger 5 failed." */
const failedLine = (round: PlanRoundView): string => {
  const names = round.stages
    .filter(
      (stage) =>
        (stage.kind === "challenger" || stage.kind === "butler") &&
        stage.status === "skipped" &&
        !stageNotNeeded(stage),
    )
    .map((stage) => stageLabel(stage));
  return names.length === 0 ? "" : `${names.join(" and ")} failed.`;
};

/** How the open round stands: bit's own fact, then what the numbers say (A25 S20). */
export interface RoundLead {
  readonly lead: string;
  /** Short facts after it; "" for none. The agent's reason follows them. */
  readonly facts: string;
}

/**
 * The first line over the open round (A25 S20). The lead is what bit knows; the agent's own
 * reason comes after it, from its start, and the width cuts it.
 */
export const roundLead = (round: PlanRoundView): RoundLead => {
  const of = (lead: string, ...said: readonly string[]): RoundLead => {
    const facts = [...said, failedLine(round)]
      .filter((each) => each !== "")
      .join(" ");
    // A colon leads to the agent's reason, not to a fact between the two.
    return { lead: facts === "" ? lead : lead.replace(/:$/, "."), facts };
  };
  const promoted =
    round.closed === 0
      ? `${String(round.intentsAdded)} of ${String(round.budget)} promoted.`
      : `${String(round.intentsAdded)} of ${String(round.budget)} promoted, ${String(round.closed)} closed.`;
  const some = round.intentsAdded + round.closed === 0 ? "" : promoted;

  if (round.disposition === "goal_paused") {
    if (round.status === "running")
      return of("Pauses the goal when the round is over:");
    if (round.stopped !== null)
      return of("Meant to pause the goal, but a safety filter had stopped it.");
    if (round.pause?.tookEffect !== true)
      return of(
        round.status === "interrupted" && !roundStoppedByServer(round)
          ? "Meant to pause the goal, but you stopped the round."
          : "Meant to pause the goal, but you had paused or ended it first.",
      );
    return of(`Paused by ${GOAL_PAUSER_WORDS[round.pause.by]}:`);
  }
  if (round.status === "running") {
    const stage = round.stages.find((each) => each.status === "running");
    if (stage === undefined) return of("The round is running.");
    const name = stageLabel(stage, round.stages);
    return of(
      stage.kind === "challenger"
        ? `${name} is working.`
        : `The ${name.toLowerCase()} is working.`,
      // Nothing is promoted before a planning agent works, so nothing is said of it.
      !plansRound(stage)
        ? ""
        : round.intentsAdded === 0
          ? "Nothing promoted yet."
          : `${String(round.intentsAdded)} promoted so far.`,
    );
  }
  if (round.stopped !== null && round.disposition === null)
    return of(
      "Planned by nobody.",
      some,
      round.pause?.by === "bit" ? "After it, bit paused the goal." : "",
    );
  if (round.status === "interrupted")
    return of(
      roundStoppedByServer(round) ? "Cut by a server stop." : "Stopped by you.",
      some,
    );
  if (round.status === "uncertain")
    return of("Ended without a definite outcome.", some);
  switch (round.disposition) {
    case "objective_met":
      return of("Objective met. This ended the goal.", some);
    case "ruled_out":
      return of("Ruled out. This ended the goal as not met.", some);
    case "waiting":
      return of("Waiting on work already out.", some);
    case "no_useful_next_action": {
      const streak =
        round.notMetAfter === null
          ? ""
          : `${String(round.nothingNewStreak)} of ${String(round.notMetAfter)} toward Not met.`;
      // It neither counted nor started the count again: the streak is the one it found.
      if (round.nothingNew === true && round.nothingNewInFlight)
        return of(
          "Nothing new, work still in flight.",
          round.nothingNewStreak === 0 ? "" : streak,
          some,
        );
      if (round.nothingNew === true)
        return of(
          streak === "" ? "Nothing new." : `Nothing new: ${streak}`,
          some,
        );
      return of("Out of ideas: nothing worth doing here.", some);
    }
    default:
      return of(
        plannedBy(round) === "fallback"
          ? "Planned by the fallback main agent."
          : "Planned by the main agent.",
        promoted,
      );
  }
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
