<script lang="ts">
  /**
   * One intent's details on the Intents tab (goal-loop slice 5a; drawn to A9 H4–H4g in
   * bug-forge C1): Generated in, its status box, its Workers, its Attempts, its observations,
   * then its History. The intent's own page (A20, `screens/Intent.svelte`) lays the same parts
   * out for its width.
   */
  import { tick } from "svelte";

  import {
    TRIAGE_CAUSE_LABELS,
    citedRequestWords,
    isWithdrawal,
    type IntentView,
  } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { ownWorkers, withReason } from "../goalFormat";
  import { readObservationsOf } from "../intentActs.svelte";
  import {
    attemptNumber,
    contestedWhy,
    generatedIn,
    holderOf,
    openQuestion,
    promotionNote,
  } from "../intentText";
  import { WORKER_REFUSED } from "../observationsText";
  import { ticking } from "../ticking.svelte";
  import { leftUnchecked } from "../triageWords";
  import IntentAttempts from "./IntentAttempts.svelte";
  import IntentCited from "./IntentCited.svelte";
  import IntentHistory from "./IntentHistory.svelte";
  import IntentKindBlock from "./IntentKindBlock.svelte";
  import IntentStateBox from "./IntentStateBox.svelte";
  import IntentWaiting from "./IntentWaiting.svelte";
  import IntentWorkers from "./IntentWorkers.svelte";

  let { app, intent, id }: { app: App; intent: IntentView; id: string } =
    $props();

  readObservationsOf(
    () => app,
    () => intent,
  );
  /** This intent's observations with the assets each linked (goal port G1). */
  let observations = $derived(
    app.goalObservations.filter(
      (observation) => observation.intentId === intent.intentId,
    ),
  );
  const clock = ticking(() =>
    intent.attemptList.some((attempt) => attempt.status === "running"),
  );
  let answers = $derived(openQuestion(intent, app.goalObservations));
  let note = $derived(promotionNote(intent));
  let holder = $derived(holderOf(intent, clock.now));

  const reopen = async (): Promise<void> => {
    await app.moveIntent(intent.intentId, "reopen");
    await tick();
    document
      .querySelector<HTMLElement>(
        `tr[data-intent="${CSS.escape(intent.intentId)}"] .row-menu`,
      )
      ?.focus();
  };
</script>

<div class="details" {id}>
  <p class="generated">
    <span class="faint">Generated in</span>
    <span class="mono strong">{generatedIn(intent, app.planRounds)}</span>
    {#if note !== ""}
      <span class="faint">· {note}</span>
    {/if}
    {#if holder !== undefined}
      <span class="faint" data-parked-holder={holder.parked || undefined}
        >· {holder.words}</span
      >
    {/if}
  </p>
  {#if intent.nodes.length > 0}
    <!-- The surface nodes it is about (surface tree ST2), as plain paths, with a mark
         between two: an operation's path starts with its method, so with a gap alone
         "…/orders GET shop…" read as one path (ST2 review 1, N8). -->
    <p class="generated" data-intent-nodes>
      <span class="faint">{intent.nodes.length === 1 ? "Node" : "Nodes"}</span>
      {#each intent.nodes as path, index (path)}
        {#if index > 0}{" "}<span class="faint node-mark" aria-hidden="true"
            >·</span
          >{" "}{/if}
        <span class="mono node-path">{path}</span>
      {/each}
    </p>
  {/if}

  {#if answers !== undefined}
    <!-- The open question it answers, in the worker's words, and the node that question is
         about (fun, R1-L7): the row's summary line gives the words way first, so a question
         of real length leaves no room there for its node. -->
    <p class="generated" data-intent-question>
      <span class="faint">Answers</span>
      <span class="question-text">{answers.text}</span>
      {#if answers.about !== undefined}
        <span class="faint">about</span>
        <span class="mono node-path">{answers.about}</span>
      {/if}
    </p>
  {/if}

  <IntentStateBox {app} {intent} onreopen={() => void reopen()} />

  <!-- What its kind carries (findings loop F5, A9b K2–K4): a finding intent's claim, its
       markers before and after a worker reported them, and what it builds on. -->
  <IntentKindBlock
    {intent}
    onopen={(intentId) => {
      // It may be on another page, in Finished, or under the filter: its row is brought up.
      app.showIntent(intentId);
    }}
  />
  <IntentWaiting {app} {intent} />

  {#if intent.status === "closed_by_planner" && (intent.closure?.attemptIds ?? []).length > 0}
    <section class="block">
      <h3>
        Cited attempts{intent.closure !== null && isWithdrawal(intent.closure)
          ? ""
          : " · and the conditions they tested"}
      </h3>
      <IntentCited {app} {intent} now={clock.now} />
    </section>
  {/if}

  {#if intent.status !== "closed_by_planner" && intent.status !== "rejected"}
    <section class="block">
      <h3>
        {ownWorkers(intent).length > 1
          ? "Workers · they run one after another"
          : "Workers"}
      </h3>
      <IntentWorkers {app} {intent} />
    </section>
  {/if}

  {#if intent.attemptList.length > 0}
    <section class="block">
      <h3>Attempts</h3>
      <IntentAttempts {app} {intent} now={clock.now} />
    </section>
  {/if}

  {#if observations.length > 0}
    <!-- Each observation with the assets it tested and used (goal port G1). -->
    <section class="block">
      <h3>Observations</h3>
      <ol class="observations">
        {#each observations as observation (observation.observationId)}
          <li
            class="observation"
            id={`observation-${observation.observationId}`}
            tabindex="-1"
          >
            <div class="observation-head">
              <span class="mono">{observation.observationId}</span>
              <!-- An inconclusive outcome with why (findings loop F1), when it says. -->
              <span class="faint"
                >{withReason(
                  observation.outcome,
                  observation.inconclusiveReason,
                )}</span
              >
              <span class="faint"
                >{attemptNumber(intent, observation.attemptId)}</span
              >
              {#if observation.workerRefused === true}
                <!-- Its worker was refused (round workerfb1): it counts for nothing. -->
                <span class="triage-chip contested" data-worker-refused
                  >{WORKER_REFUSED}</span
                >
              {/if}
              {#if observation.triage !== undefined}
                <!-- Where its triage stands (findings loop F4). -->
                <span
                  class={["triage-chip", observation.triage.status]}
                  data-triage-status={observation.triage.status}
                  >{observation.triage.status === "valid"
                    ? observation.triage.decidedBy === "operator"
                      ? "Triage · marked valid by you"
                      : "Triage · valid"
                    : `Triage ${leftUnchecked(observation.triage) ? "left unchecked" : "pending"}${observation.triage.cause === null ? "" : ` · ${TRIAGE_CAUSE_LABELS[observation.triage.cause].toLowerCase()}`}`}</span
                >
                {#if observation.triage.contested !== undefined}
                  <!-- Its own attempt's result check was dismissed over a request it
                       cites (F5 review 1, L8 / M3): it stands, and is not settled. -->
                  <span class="triage-chip contested" data-contested
                    >Contested by its attempt's result check</span
                  >
                {/if}
              {/if}
            </div>
            {#if observation.triage?.contested !== undefined}
              <!-- Why, in the row itself (F5 review 2, N3): it was the chip's hover title
                   only, and a tablet has no hover. -->
              <p class="contested-why" data-contested-why>
                {contestedWhy(intent, observation.triage.contested)}
              </p>
            {/if}
            <p class="claim">{observation.testedClaim}</p>
            {#if observation.resultLine !== null}
              <p class="result">
                <span class="quiet">Worker's result:</span>
                {observation.resultLine}
              </p>
            {/if}
            {#if (observation.requests ?? []).length > 0}
              <p class="result cited-requests">
                <span class="quiet">Cited requests:</span>
                <span class="mono"
                  >{(observation.requests ?? [])
                    .map(citedRequestWords)
                    .join(", ")}</span
                >
              </p>
            {/if}
            {#if observation.assets.length === 0}
              <p class="quiet">No assets linked.</p>
            {:else}
              <ul class="linked">
                {#each observation.assets as link (`${link.assetId}:${link.relation}`)}
                  <li>
                    <span class="faint">{link.relation}</span>
                    <span class="mono">{link.identity}</span>
                  </li>
                {/each}
              </ul>
            {/if}
          </li>
        {/each}
      </ol>
    </section>
  {/if}

  {#if intent.history.length > 0}
    <section class="block">
      <h3>History</h3>
      <IntentHistory {app} {intent} />
    </section>
  {/if}
</div>

<style>
  /* H4's expansion: on the deep background, indented under the question (44px). */
  .details {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 16px 14px 44px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .faint {
    color: var(--text-faint);
  }
  .strong {
    color: var(--text-base);
  }
  .quiet {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .generated {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .node-path {
    overflow-wrap: anywhere;
  }
  h3 {
    margin: 0;
    padding: 10px 0 4px;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  ol,
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  /* A positive's triage, beside an attempt's chip and an observation's id (F4). */
  .triage-chip {
    flex: 0 0 auto;
    padding: 0 7px;
    border: 1px dashed var(--border-base);
    border-radius: 9px;
    color: var(--text-muted);
    font: 400 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .triage-chip.pending {
    border: 1px solid var(--state-border-warning);
    color: var(--state-fg-warning);
  }
  .triage-chip.valid {
    border-style: solid;
  }
  .triage-chip.contested {
    border: 1px solid var(--state-border-warning);
    color: var(--state-fg-warning);
  }
  .contested-why {
    margin-top: 4px;
    color: var(--state-fg-warning);
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
    overflow-wrap: anywhere;
  }

  .observations {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .observation {
    padding-top: 6px;
    border-top: 1px solid var(--border-muted);
  }
  .observation-head {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }
  .claim {
    margin: 2px 0;
    color: var(--text-base);
  }
  .linked {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .linked li {
    display: flex;
    gap: 8px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
</style>
