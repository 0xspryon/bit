<script lang="ts">
  /**
   * What was decided for the operator while the goal was in YOLO mode (round yolo1), newest
   * first: what, by whom, why, and the one act that overrules it, which is the one the page
   * of that thing has too. An overruled one says so: the next round reads it as the
   * operator's.
   */
  import type { WaitingDecisionView } from "@bit/contracts";
  import { tick } from "svelte";

  import type { App } from "../app.svelte";
  import { IconAngleDown, IconCheck } from "../icons";
  import { constraintPlace } from "../place";
  import { deciderWords, decisionWords, overruledWords } from "../yoloText";
  import Button from "./Button.svelte";
  import IntentDialogs from "./IntentDialogs.svelte";
  import LinkedText from "./LinkedText.svelte";
  import PlaceLink from "./PlaceLink.svelte";
  import When from "./When.svelte";

  let { app }: { app: App } = $props();

  /** How many are shown before Show all. */
  const SHOWN = 8;

  let decisions = $derived(app.yolo.decisions);
  let all = $state(false);
  let shown = $derived(all ? decisions : decisions.slice(0, SHOWN));
  /** The decision whose button was pressed last: a refusal is said on its row. */
  let pressed = $state("");

  const intentPlace = (intentId: string) =>
    ({
      kind: "intent",
      targetId: app.viewTargetId,
      goalId: app.openGoalId,
      intentId,
    }) as const;

  /** Whether the button of this decision has a request out. */
  const busy = (decision: WaitingDecisionView): boolean =>
    decision.overrule === "reopen_intent"
      ? app.intentMovingId === decision.intentId
      : decision.overrule === "change_answer"
        ? app.plannerQuestionBusy.includes(decision.subjectId)
        : app.constraints.busy && pressed === decision.decisionId;

  /** Why its last press was refused. */
  const refusal = (decision: WaitingDecisionView): string => {
    if (pressed !== decision.decisionId) return "";
    switch (decision.kind) {
      case "constraint":
        return app.constraints.detail;
      case "planner_question":
        return app.plannerQuestionDetail[decision.subjectId] ?? "";
      default:
        return app.intentMoveDetailId === decision.intentId
          ? app.intentMoveDetail
          : "";
    }
  };

  async function reopen(decision: WaitingDecisionView): Promise<void> {
    if (decision.intentId === null) return;
    pressed = decision.decisionId;
    await app.moveIntent(decision.intentId, "reopen");
    await again(decision);
  }

  async function approve(decision: WaitingDecisionView): Promise<void> {
    pressed = decision.decisionId;
    await app.constraints.approve(decision.subjectId);
    await again(decision);
  }

  /** The list as it is now, with focus kept on the row whose button may be gone. */
  async function again(decision: WaitingDecisionView): Promise<void> {
    await app.yolo.load(app.openGoalId);
    await tick();
    const row = document.getElementById(`decided-${decision.decisionId}`);
    if (row !== null && row.querySelector("button") === null) row.focus();
  }

  async function changeAnswer(decision: WaitingDecisionView): Promise<void> {
    pressed = decision.decisionId;
    await app.answerPlannerQuestion(decision.subjectId);
    await tick();
    if (app.openGoalTab === "chat")
      document.getElementById("goal-message")?.focus();
  }
</script>

{#if decisions.length > 0}
  <section class="decided" aria-labelledby="decided-for-you">
    <header class="head">
      <IconCheck width="13" height="13" aria-hidden="true" />
      <h2 id="decided-for-you">Decided for you</h2>
      <span class="count">{decisions.length}</span>
      <span class="spacer"></span>
      <span class="sub">The next round reads what you overrule as yours</span>
      {#if decisions.length > SHOWN}
        <Button
          size="sm"
          variant="quiet"
          expanded={all}
          onclick={() => (all = !all)}
        >
          <span class="fold"
            >{all ? "Show fewer" : `Show all ${String(decisions.length)}`}<span
              class={["chevron", all && "open"]}
              aria-hidden="true"><IconAngleDown width="11" height="11" /></span
            ></span
          >
        </Button>
      {/if}
    </header>
    <ul class="rows">
      {#each shown as decision (decision.decisionId)}
        {@const said = refusal(decision)}
        <li
          class={["row", decision.overruledAt !== null && "over"]}
          id="decided-{decision.decisionId}"
          data-decision={decision.kind}
          tabindex="-1"
        >
          <div class="main">
            <p class="what">{decisionWords(decision)}</p>
            <p class="about">
              {#if decision.intentId !== null && decision.kind !== "planner_question" && decision.kind !== "constraint"}
                <PlaceLink {app} place={intentPlace(decision.intentId)}
                  >{decision.about}</PlaceLink
                >
              {:else}{decision.about}{/if}
            </p>
            {#if decision.answer !== null}
              <p class="answer">{decision.answer}</p>
            {/if}
            <p class="why">
              <LinkedText
                {app}
                text={decision.reason}
                goalId={app.openGoalId}
              />
            </p>
            <p class="meta">
              {deciderWords(decision)}
              {#if decision.roundId !== null && decision.roundNumber !== null}
                · <PlaceLink
                  {app}
                  place={{
                    kind: "goal",
                    targetId: app.viewTargetId,
                    goalId: app.openGoalId,
                    tab: "planner",
                    round: decision.roundId,
                  }}>round {decision.roundNumber}</PlaceLink
                >
              {/if}
              · <When at={decision.decidedAt} />
            </p>
            {#if said !== ""}
              <p class="refused" role="alert">{said}</p>
            {/if}
          </div>
          <div class="side">
            {#if decision.overruledAt !== null}
              <span class="overruled"
                >{overruledWords(decision)} · <When
                  at={decision.overruledAt}
                /></span
              >
            {/if}
            {#if decision.overrule === "withdraw_intent" && decision.intentId !== null}
              {@const intentId = decision.intentId}
              <Button
                size="sm"
                variant="outline"
                title="Reject this intent: no worker runs it, and the planner reads your reason"
                onclick={() => {
                  pressed = decision.decisionId;
                  app.openIntentDialog({ kind: "reject", intentId });
                }}>Reject intent…</Button
              >
            {:else if decision.overrule === "reopen_intent"}
              <Button
                size="sm"
                variant="outline"
                loading={busy(decision)}
                title="Reopen this intent: it waits for a worker, as an intent you approved"
                onclick={() => void reopen(decision)}>Reopen intent</Button
              >
            {:else if decision.overrule === "change_answer"}
              <Button
                size="sm"
                variant="outline"
                loading={busy(decision)}
                title="Opens the goal chat, where the goal agent works the answer out with you and records the one you confirm"
                onclick={() => void changeAnswer(decision)}
                >{decision.answer === null
                  ? "Answer it"
                  : "Change the answer"}</Button
              >
            {:else if decision.overrule === "approve_constraint"}
              <Button
                size="sm"
                variant="outline"
                loading={busy(decision)}
                title="Approve this constraint: every agent working there is given it"
                onclick={() => void approve(decision)}>Approve it</Button
              >
            {:else if decision.overrule === "retire_constraint"}
              <PlaceLink
                {app}
                cls="act"
                place={constraintPlace(app.viewTargetId, decision.subjectId)}
                >Retire it in Constraints</PlaceLink
              >
            {:else if decision.overrule === "check_it" && decision.intentId !== null}
              <PlaceLink {app} cls="act" place={intentPlace(decision.intentId)}
                >Check it on the intent</PlaceLink
              >
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  </section>
  <IntentDialogs {app} />
{/if}
{#if app.yolo.decisionsDetail !== ""}
  <p class="refused" role="status">{app.yolo.decisionsDetail}</p>
{/if}

<style>
  .decided {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--border-base);
    border-radius: 10px;
    background: var(--bg-layer-01);
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    min-height: 40px;
    padding: 4px 10px 4px 14px;
    box-sizing: border-box;
    border-bottom: 1px solid var(--border-muted);
    background: var(--bg-deep);
    color: var(--icon-muted);
  }
  h2 {
    margin: 0;
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .count {
    color: var(--text-muted);
    font: 500 12px/16px var(--font-mono);
  }
  .spacer {
    flex: 1;
  }
  .sub {
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .fold {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .chevron {
    display: inline-flex;
  }
  .chevron.open {
    transform: rotate(180deg);
  }
  .rows {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .row {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    padding: 10px 14px;
  }
  .row + .row {
    border-top: 1px solid var(--border-base);
  }
  .row:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .main {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .what {
    color: var(--text-base);
    font: 500 13px/19px var(--font-sans);
  }
  .about {
    color: var(--text-base);
    font: 400 13px/19px var(--font-sans);
  }
  .answer {
    color: var(--text-base);
    font: 600 13px/19px var(--font-sans);
  }
  .why {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .meta,
  .overruled {
    color: var(--text-muted);
    font: 400 11px/16px var(--font-sans);
  }
  .over .what,
  .over .about,
  .over .answer {
    color: var(--text-muted);
  }
  .side {
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
    max-width: 40%;
    text-align: right;
  }
  .side :global(.act) {
    color: var(--text-base);
    font: 500 12px/24px var(--font-sans);
  }
  .refused {
    margin: 0;
    color: var(--state-fg-danger);
    font: 400 12px/16px var(--font-sans);
  }
</style>
