<script lang="ts">
  /**
   * What an intent's status asks or says, in a box: a proposal waiting for approval, a
   * side-quest and its why, a rejection or a decline with its reason, the planner's closure
   * with the conditions it stands on (A9 H4d2), a completed one's outcome (H4d).
   *
   * On the intent's own page (`page`, A20) the outcome is a line of the header, and Reopen is
   * one of its buttons, so neither is drawn here.
   */
  import {
    NO_ANSWER_REFUSED,
    SIDE_QUEST_WIDEN_HINT,
    isDeclinedProposal,
    isWithdrawal,
    type IntentView,
  } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { outcomeSentence, sideQuestMark } from "../goalFormat";
  import { IconBan, IconUndo } from "../icons";
  import { intentActs } from "../intentActs.svelte";
  import {
    closedInRound,
    closureWords,
    refusalLine,
    rejectedBy,
  } from "../intentText";
  import Button from "./Button.svelte";

  let {
    app,
    intent,
    page = false,
    onreopen,
  }: {
    app: App;
    intent: IntentView;
    page?: boolean;
    /** Reopen in the box, in the row. */
    onreopen?: (() => void) | undefined;
  } = $props();

  let outcome = $derived(outcomeSentence(intent));
  /** Proposed by the planner as a side-quest (findings loop F8b), with its why. */
  let sideQuest = $derived(sideQuestMark(intent));
  /** Its goal is in YOLO mode (round yolo1): the planner's next round decides a proposal. */
  let yolo = $derived(
    app.openGoalView?.goalId === intent.goalId &&
      app.openGoalView?.yolo !== undefined,
  );
  /** Reopen is offered only where the row's menu offers it too. */
  let canReopen = $derived(
    intentActs(app, intent).some((act) => act.id === "reopen"),
  );
</script>

{#if sideQuest !== undefined && intent.status !== "proposed" && intent.status !== "rejected"}
  <!-- An approved side-quest (findings loop F8b): the goal's definition may need widening. -->
  <p class="box side-quest widen" data-side-quest-widen>
    {SIDE_QUEST_WIDEN_HINT}
  </p>
{/if}
{#if intent.refusedWorkers !== undefined}
  <!-- Its workers refused and nothing else counts as an answer (round workerfb1). -->
  <div class="box" data-part="refused">
    <strong class="box-head"
      ><IconBan width="11" height="11" /> {NO_ANSWER_REFUSED}</strong
    >
    {#each intent.refusedWorkers as refused (refused.attemptId)}
      <p>
        Worker {refused.index + 1}: {refusalLine(
          refused,
        )}.{#if refused.quote !== null}{" "}It wrote: “{refused.quote}”{/if}
      </p>
    {/each}
    <p>
      Nothing recorded for this intent counts as an answer, so it is open again.
      {yolo
        ? "YOLO mode is on: the planner's next round decides it, unless you do first."
        : "Run it again, suggest a worker with a model of another family, or reject it."}
    </p>
  </div>
{/if}
{#if intent.status === "proposed" && sideQuest !== undefined}
  <!-- A side-quest (findings loop F8b): outside the goal's objective, the planner's why. -->
  <div class="box side-quest" data-side-quest-box>
    <strong
      >Side-quest · {yolo
        ? "the planner decides it"
        : "waiting for your approval"}</strong
    >
    <p>
      The planner proposed it as outside this goal's objective: {sideQuest.why}
    </p>
    <p>
      {#if yolo}YOLO mode is on: the next round decides it, unless you do first.{/if}
      Approve it {page ? "above" : "in its row"} and it opens in this goal; Decline
      it with a reason if it should not be tested here.
    </p>
  </div>
{:else if intent.status === "proposed"}
  <div class="box">
    <strong
      >{yolo ? "The planner decides it" : "Waiting for your approval"}</strong
    >
    <p>
      {#if yolo}YOLO mode is on: the next round decides it, unless you do first.{/if}
      {intent.promotion?.approvalReason ??
        "The goal asks for approval on every new intent."} Approve it {page
        ? "above"
        : "in its row"} and the loop runs it; Decline it if it should not be tested.
    </p>
  </div>
{:else if intent.status === "rejected" && intent.rejection !== null}
  <div class="box">
    <strong
      >{isDeclinedProposal(intent) ? "Declined" : "Rejected"}
      {rejectedBy(intent.rejection)} · not to be tested{sideQuest === undefined
        ? ""
        : " · side-quest"}</strong
    >
    <p>{intent.rejection.reason}</p>
  </div>
{:else if intent.status === "closed_by_planner" && intent.closure !== null}
  {@const closure = intent.closure}
  <!-- A9 H4d2: the main agent's call, credited to it, with Reopen in the box. -->
  <div class="box closed">
    <strong class="box-head"
      ><IconBan width="11" height="11" /> Closed by planner · {closureWords(
        closure,
      )}</strong
    >
    <p>
      “{closure.reason}” — Main agent{closedInRound(
        intent,
        app.planRounds,
      )}.{isWithdrawal(closure) ? "" : ` Under: ${closure.conditions}.`} This is the
      planner's call, not a test result of this intent.
      {#if canReopen}<em>Reopen</em> makes it eligible, so a worker tests it{isWithdrawal(
          closure,
        )
          ? ""
          : " — for example under other conditions"}.{/if}
    </p>
    {#if canReopen && !page}
      <div class="box-actions">
        <Button variant="outline" size="sm" onclick={() => onreopen?.()}>
          <IconUndo width="11" height="11" />
          Reopen
        </Button>
      </div>
    {/if}
  </div>
{:else if outcome !== null && !page}
  <div class={["box", intent.status]}>
    <strong>{outcome}</strong>
  </div>
{/if}

<style>
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 4px 0;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-base);
  }
  /* A side-quest (findings loop F8b): dashed like a proposal's own mark. */
  .box.side-quest {
    border-style: dashed;
  }
  .box.widen {
    color: var(--text-muted);
    font-size: 12px;
  }
  .box strong {
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  .box p {
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
  }
  .box.completed_positive {
    border-color: var(--state-border-success);
  }
  .box.completed_inconclusive {
    border-color: var(--state-border-warning);
  }
  /* H4d2: the closure's head with its mark, and Reopen inside the box. */
  .box-head {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .box-actions {
    display: flex;
    margin-top: 4px;
  }
</style>
