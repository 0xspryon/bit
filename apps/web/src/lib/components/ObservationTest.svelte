<script lang="ts">
  /**
   * The test an observation rests on, in its record's format: case-based (the setup, the
   * actors and how they relate, then each case with its numbered actions) or summary (its
   * conditions, what was seen, the evidence).
   *
   * On the observation's own page (`page`, A19) each case is a card that opens folded out and
   * folds to its header, with the method and endpoint and what was seen the loudest things in
   * an action. In the panel it is the narrow column it always was.
   */
  import type { Observation } from "@bit/contracts";
  import { SvelteSet } from "svelte/reactivity";

  import { IconAngleDown, IconAngleRight } from "../icons";
  import {
    actorsOf,
    callText,
    plainRequestId,
    relationshipsOf,
    windowText,
  } from "../observationsText";
  import RecordSection from "./RecordSection.svelte";

  let {
    observation,
    now,
    page = false,
  }: { observation: Observation; now: number; page?: boolean } = $props();

  const uid = $props.id();
  /** The cases folded to their header, by id. Every case starts open. */
  const folded = new SvelteSet<string>();
  const fold = (id: string): void => {
    if (!folded.delete(id)) folded.add(id);
  };

  const count = (n: number, one: string): string =>
    `${String(n)} ${one}${n === 1 ? "" : "s"}`;
</script>

{#snippet evidence(refs: readonly string[])}
  {#if refs.length > 0}
    <p class="faint small evidence">
      Evidence <span class="mono"
        >{page ? refs.map(plainRequestId).join("  ") : refs.join(" · ")}</span
      >
    </p>
  {/if}
{/snippet}

<div class={["test", { page }]}>
  {#if observation._tag === "caseBased"}
    {@const relationships = relationshipsOf(observation.cases)}
    <RecordSection
      title={page ? "The test · case-based" : "Test · case-based"}
      data-format="caseBased"
    >
      {#if observation.setup !== ""}
        <p class="prose">{observation.setup}</p>
      {/if}
      <div class="setting">
        <h4>Actors</h4>
        <ul class="actors">
          {#each actorsOf(observation.cases) as actor, index (index)}
            <li>
              <span class="mono strong">{actor.id}</span>
              <span class="who"
                >{actor.account ?? "unauthenticated"}<span class="more"
                  >{actor.role === null ? "" : ` · ${actor.role}`} · {actor.clientIdentity}</span
                ></span
              >
            </li>
          {/each}
        </ul>
        {#if relationships.length > 0}
          <h4>Relationships</h4>
          <ul>
            {#each relationships as relation, index (index)}
              <li>
                <span class="mono">{relation.subject}</span> ·
                <span class="muted">{relation.relation}</span> ·
                <span class="mono">{relation.object}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
      {#each observation.cases as testCase, index (testCase.id)}
        {@const open = !folded.has(testCase.id)}
        <div class="case" data-case={testCase.id}>
          {#if page}
            <button
              type="button"
              class="case-head"
              aria-expanded={open}
              aria-controls="{uid}-{index}"
              onclick={() => fold(testCase.id)}
            >
              {#if open}<IconAngleDown
                  width="12"
                  height="12"
                  aria-hidden="true"
                />{:else}<IconAngleRight
                  width="12"
                  height="12"
                  aria-hidden="true"
                />{/if}
              <span class="mono strong">{testCase.id}</span>
              <span class="purpose">{testCase.purpose}</span>
              <span class="faint small"
                >{count(testCase.actions.length, "action")} · {count(
                  testCase.actions.reduce(
                    (sum, action) => sum + action.requestCount,
                    0,
                  ),
                  "request",
                )}</span
              >
            </button>
          {:else}
            <p class="case-head">
              <span class="mono strong">{testCase.id}</span>
              {testCase.purpose}
            </p>
          {/if}
          <div class="case-body" id="{uid}-{index}" hidden={!open}>
            <dl>
              <dt>Time window</dt>
              <dd>
                {windowText(testCase.windowStart, testCase.windowEnd, now)}
              </dd>
              <dt>Test bounds</dt>
              <dd>{testCase.testBounds}</dd>
              <dt>Configuration</dt>
              <dd>{testCase.configuration}</dd>
            </dl>
            <ol class="actions">
              {#each testCase.actions as action, step (step)}
                <li>
                  <p class="action-head">
                    <span class="mono strong actor">{action.actorId}</span>
                    <span class="mono call">{callText(action)}</span>
                    <span class="faint"
                      >{count(action.requestCount, "request")}</span
                    >
                  </p>
                  <p class="muted did">{action.description}</p>
                  <p class="saw">{action.observedBehavior}</p>
                  {@render evidence(action.evidenceRefs)}
                </li>
              {/each}
            </ol>
            {#if testCase.limitations.length > 0}
              <div class="case-limits">
                <p class="faint small">Limitations</p>
                <ul class="muted small">
                  {#each testCase.limitations as limitation, index (index)}
                    <li>{limitation}</li>
                  {/each}
                </ul>
              </div>
            {/if}
          </div>
        </div>
      {/each}
    </RecordSection>
  {:else}
    {@const conditions = observation.conditions}
    <RecordSection
      title={page ? "The test · summary" : "Test · summary"}
      data-format="summary"
    >
      <div class="setting">
        <dl>
          <dt>Endpoint</dt>
          <dd class="mono">{conditions.endpoint}</dd>
          <dt>Account</dt>
          <dd>{conditions.account}</dd>
          <dt>Client identity</dt>
          <dd>{conditions.clientIdentity}</dd>
          <dt>Method</dt>
          <dd class="mono">{conditions.method}</dd>
          <dt>Configuration</dt>
          <dd>{conditions.configuration}</dd>
          <dt>Time window</dt>
          <dd>
            {windowText(conditions.windowStart, conditions.windowEnd, now)}
          </dd>
          <dt>Requests</dt>
          <dd class="mono">{conditions.requestCount}</dd>
        </dl>
      </div>
      <p class="prose">{observation.observedBehavior}</p>
      {@render evidence(observation.evidenceRefs)}
    </RecordSection>
  {/if}
</div>

<style>
  .test {
    min-width: 0;
    font: 400 13px/20px var(--font-sans);
    overflow-wrap: anywhere;
  }
  h4 {
    margin: 4px 0 0;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
  }
  p {
    margin: 0;
  }
  ul,
  ol {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: 0 0 0 16px;
  }
  .setting {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .setting ul {
    gap: 4px;
    padding: 0;
    list-style: none;
  }
  .muted {
    color: var(--text-muted);
  }
  .faint {
    color: var(--text-faint);
  }
  .small {
    font-size: 12px;
    line-height: 18px;
  }
  .mono {
    font-family: var(--font-mono);
    font-size: 12px;
  }
  .strong {
    font-weight: 600;
  }
  .evidence .mono {
    white-space: pre-wrap;
  }
  dl {
    display: grid;
    grid-template-columns: 120px minmax(0, 1fr);
    gap: 4px 12px;
    margin: 0;
  }
  dt {
    color: var(--text-muted);
    font-size: 12px;
  }
  dd {
    margin: 0;
  }
  .case {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
  }
  .case-head {
    font-weight: 500;
  }
  .case-body {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .case-body[hidden] {
    display: none;
  }
  .case-limits {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .actions {
    gap: 10px;
  }
  .action-head {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  /* ── On the observation's own page (A19) ─────────────────────────────── */
  .page .prose {
    font: 400 14px/22px var(--font-sans);
    text-wrap: pretty;
  }
  .page .setting,
  .page .case {
    padding: 12px 16px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
  }
  .page .setting,
  .page .case {
    margin-top: 4px;
  }
  .page h4 {
    margin: 0;
    font-weight: 400;
  }
  .page ul + h4 {
    margin-top: 6px;
  }
  .page .actors li {
    display: grid;
    grid-template-columns: minmax(64px, max-content) minmax(0, 1fr);
    gap: 12px;
  }
  .page .more {
    color: var(--text-muted);
  }
  .page dl {
    font-size: 12px;
    line-height: 18px;
  }
  .page button.case-head {
    display: flex;
    align-items: baseline;
    gap: 10px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-base);
    font: 500 14px/20px var(--font-sans);
    text-align: left;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .page .case-head:focus-visible {
    border-radius: var(--radius-sm);
    outline: 2px solid var(--border-focus);
    outline-offset: 4px;
  }
  .page .case-head :global(svg) {
    flex: none;
    align-self: flex-start;
    margin-top: 4px;
    color: var(--icon-muted);
  }
  .page .case-head .strong {
    flex: 0 1 auto;
    max-width: 40%;
    font-size: 13px;
  }
  .page .purpose {
    flex: 1;
    min-width: 0;
  }
  .page .case-head .faint {
    flex: none;
    font-weight: 400;
  }
  /* 768 px with the rail open: what the case is for goes under its id. */
  @container (max-width: 599px) {
    .page button.case-head {
      flex-wrap: wrap;
      row-gap: 4px;
    }
    .page .case-head .strong {
      flex: 1;
      max-width: none;
    }
    .page .purpose {
      flex: 1 0 100%;
      order: 1;
      padding-left: 22px;
    }
  }
  .page .case-body > dl,
  .page .case-limits {
    padding-left: 22px;
  }
  .page .case-limits {
    gap: 2px;
    padding-top: 10px;
    border-top: 1px solid var(--border-muted);
  }
  .page .case-limits ul {
    padding-left: 16px;
  }
  .page .actions {
    gap: 0;
    margin-top: 4px;
    padding: 0;
    list-style: none;
    counter-reset: action;
  }
  .page .actions li {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 12px 0 12px 28px;
    border-top: 1px solid var(--border-muted);
    counter-increment: action;
  }
  .page .action-head {
    position: relative;
    align-items: baseline;
    gap: 0 8px;
  }
  .page .action-head::before {
    position: absolute;
    left: -28px;
    width: 20px;
    color: var(--text-faint);
    font: 500 12px/20px var(--font-mono);
    text-align: right;
    content: counter(action);
  }
  .page .actor {
    color: var(--text-muted);
  }
  .page .call {
    flex: 1 1 240px;
    min-width: 0;
    font-size: 13px;
    font-weight: 600;
  }
  .page .action-head .faint,
  .page .did {
    font-size: 12px;
    line-height: 18px;
  }
  .page .saw {
    padding-left: 10px;
    border-left: 2px solid var(--border-strong);
    font: 400 14px/22px var(--font-sans);
    text-wrap: pretty;
  }
  .page .evidence .mono {
    color: var(--text-muted);
  }
</style>
