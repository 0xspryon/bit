<script lang="ts">
  /**
   * The Surface graph's node sheet (SGP, design S1/S4, F3c): what bit holds on one node,
   * read-only.
   *
   * **One goal:** the breadcrumb, the node, its canonical path, then its Questions,
   * Intents, Observations and Constraints, each with its count. Every list is the node's
   * own — nothing is gathered from below it — and every record is shown as the server
   * returned it: there is no action on any of them.
   *
   * **The whole target:** bit keeps questions, intents and observations per goal, so this
   * view shows only the row's two numbers as tiles, the node's constraints (which belong to
   * the target), and a line pointing at the goal picker.
   */
  import {
    INCONCLUSIVE_REASON_LABELS,
    INCONCLUSIVE_REASON_MEANINGS,
    INTENT_KIND_LABELS,
    type ConstraintView,
    type SurfaceNodeObservation,
    type SurfaceNodeQuestion,
    type SurfaceNodeRecordsView,
  } from "@bit/contracts";

  import CopyButton from "./CopyButton.svelte";
  import SurfaceBadge from "./SurfaceBadge.svelte";
  import { IconClose, IconGoal } from "../icons";
  import { agoText } from "../plannerChannels";
  import type { GraphNode } from "../surfaceGraph";
  import type { SurfaceReadState } from "../surfaceGraph.svelte";

  let {
    node,
    ancestors,
    wholeTarget,
    records,
    recordsState,
    recordsDetail,
    constraints,
    link,
    onselect,
    onclose,
    onpickgoal,
  }: {
    node: GraphNode;
    /** The node's drawn ancestors, host first. */
    ancestors: readonly GraphNode[];
    wholeTarget: boolean;
    records: SurfaceNodeRecordsView | undefined;
    recordsState: SurfaceReadState;
    recordsDetail: string;
    /** The node's own constraints. */
    constraints: readonly ConstraintView[];
    /** A link that opens the page on this node. */
    link: string;
    onselect: (path: string) => void;
    onclose: () => void;
    onpickgoal: () => void;
  } = $props();

  /** Read once per open, so "14 min ago" does not tick while the sheet is up. */
  let now = $derived.by(() => {
    void records;
    return Date.now();
  });

  /** Open questions first; then as the server listed them. */
  let questions = $derived<SurfaceNodeQuestion[]>(
    records === undefined
      ? []
      : [
          ...records.questions.filter((each) => each.open),
          ...records.questions.filter((each) => !each.open),
        ],
  );
  /** Newest first. */
  let observations = $derived<SurfaceNodeObservation[]>(
    records === undefined
      ? []
      : [...records.observations].sort(
          (a, b) => b.recordedAt - a.recordedAt || b.sequence - a.sequence,
        ),
  );
  let intents = $derived(records?.intents ?? []);

  /** A crumb says an operation with its method, as its path does: `GET /api/orders/{id}`. */
  const crumbOf = (each: GraphNode): string =>
    each.badgeKind === "method" ? `${each.badge} ${each.name}` : each.name;

  let below = (total: number, own: number): string => {
    const under = total - own;
    return under > 0 ? `${String(under)} below` : "nothing below";
  };
</script>

{#snippet sectionHead(title: string, count: number | undefined)}
  <div class="section-head">
    <h3>{title}</h3>
    {#if count !== undefined}<span class="count">{count}</span>{/if}
  </div>
{/snippet}

{#snippet pending()}
  {#if recordsState === "failed"}
    <p class="empty failed">{recordsDetail}</p>
  {:else}
    <p class="empty">Reading…</p>
  {/if}
{/snippet}

<aside class="sheet" aria-label="Node detail">
  <div class="inner">
    <nav class="crumbs" aria-label="Where this node is">
      <ol>
        {#each ancestors as each (each.nodeId)}
          <li>
            <button
              type="button"
              class="crumb"
              onclick={() => onselect(each.path)}>{crumbOf(each)}</button
            >{" "}<span class="sep" aria-hidden="true">/</span>
          </li>
        {/each}
        <li>
          <span class="crumb current" aria-current="page">{crumbOf(node)}</span>
        </li>
      </ol>
    </nav>

    <div class="title-row">
      <SurfaceBadge {node} />
      <h2>{node.name}</h2>
      <span class="grow"></span>
      <CopyButton text={link} label="Copy link to this node" glyph="link" />
      <button
        type="button"
        class="close"
        aria-label="Close detail"
        title="Close (Esc)"
        onclick={onclose}
      >
        <IconClose width="12" height="12" aria-hidden="true" />
      </button>
    </div>

    <div class="path">
      <code>{node.path}</code>
      <CopyButton text={node.path} label="Copy path" />
    </div>

    {#if wholeTarget}
      <div class="tiles">
        <div class="tile">
          <span class="tile-label">Assets</span>
          <span class="tile-number">{node.whole.assets}</span>
          <span class="tile-below"
            >{below(node.whole.assetsBelow, node.whole.assets)}</span
          >
        </div>
        <div class="tile">
          <span class="tile-label">Obs</span>
          <span class="tile-number">{node.whole.observations}</span>
          <span class="tile-below"
            >{below(
              node.whole.observationsBelow,
              node.whole.observations,
            )}</span
          >
        </div>
      </div>
    {:else}
      <section aria-label="Questions">
        {@render sectionHead(
          "Questions",
          records === undefined ? undefined : questions.length,
        )}
        {#if records === undefined}
          {@render pending()}
        {:else if questions.length === 0}
          <p class="empty">No open questions on this node.</p>
        {:else}
          <ul class="cards">
            {#each questions as question (question.address)}
              <li class="card">
                <div class="lead">
                  {#if question.open}
                    <span class="pill warning"
                      ><span class="glyph" aria-hidden="true">?</span>open</span
                    >
                  {:else}
                    <span class="pill">answered</span>
                  {/if}
                  <span class="text">{question.text}</span>
                </div>
                <div class="meta">
                  <span class="mono">{question.address}</span>{" "}<span
                    class="dot"
                    aria-hidden="true">·</span
                  >{" "}<span>{question.goalTitle}</span>
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section aria-label="Intents">
        {@render sectionHead(
          "Intents",
          records === undefined ? undefined : intents.length,
        )}
        {#if records === undefined}
          {@render pending()}
        {:else if intents.length === 0}
          <p class="empty">No unfinished intents on this node.</p>
        {:else}
          <ul class="cards">
            {#each intents as intent (intent.intentId)}
              <li class="card">
                <div class="lead">
                  {#if intent.status === "claimed"}
                    <span class="pill"
                      ><span class="glyph" aria-hidden="true">▸</span
                      >running</span
                    >
                  {:else if intent.status === "proposed"}
                    <span class="pill dashed">proposed</span>
                  {:else}
                    <span class="pill">open</span>
                  {/if}
                  <span class="text">{intent.text}</span>
                </div>
                <div class="meta">
                  <span>{INTENT_KIND_LABELS[intent.kind].toLowerCase()}</span
                  >{" "}<span class="dot" aria-hidden="true">·</span>{" "}<span
                    >{intent.goalTitle}</span
                  >
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section aria-label="Observations">
        {@render sectionHead(
          "Observations",
          records === undefined ? undefined : observations.length,
        )}
        {#if records === undefined}
          {@render pending()}
        {:else if observations.length === 0}
          <p class="empty">Nothing recorded on this node yet.</p>
        {:else}
          <ul class="cards">
            {#each observations as observation (observation.observationId)}
              <li class="card">
                <div class="lead">
                  {#if observation.outcome === "positive"}
                    <span class="pill success"
                      ><span class="glyph" aria-hidden="true">+</span>claim held</span
                    >
                  {:else if observation.outcome === "negative"}
                    <span class="pill info"
                      ><span class="glyph" aria-hidden="true">−</span>claim
                      refuted</span
                    >
                  {:else if observation.inconclusiveReason === null}
                    <span class="pill"
                      ><span class="glyph" aria-hidden="true">?</span
                      >inconclusive</span
                    >
                  {:else}
                    <span
                      class="pill"
                      title={INCONCLUSIVE_REASON_MEANINGS[
                        observation.inconclusiveReason
                      ]}
                      ><span class="glyph" aria-hidden="true">?</span
                      >inconclusive · {INCONCLUSIVE_REASON_LABELS[
                        observation.inconclusiveReason
                      ]}</span
                    >
                  {/if}
                  <span class="text">{observation.claim}</span>
                </div>
                <div class="meta">
                  {#each observation.requestIds as id (id)}<span
                      class="mono request">#{id}</span
                    >{" "}{/each}{#if observation.requestIds.length > 0}<span
                      class="dot"
                      aria-hidden="true">·</span
                    >{" "}{/if}<span
                    >{agoText(observation.recordedAt, now)}</span
                  >{" "}<span class="dot" aria-hidden="true">·</span>{" "}<span
                    >{observation.goalTitle}</span
                  >
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    {/if}

    <section aria-label="Constraints">
      {@render sectionHead("Constraints", constraints.length)}
      {#if constraints.length === 0}
        <p class="empty">None.</p>
      {:else}
        <ul class="constraints">
          {#each constraints as constraint (constraint.id)}
            <li>
              {#if constraint.status === "approved"}
                <span class="pill">approved</span>
              {:else}
                <span class="pill warning dashed">awaiting your review</span>
              {/if}
              <span>{constraint.rule}</span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    {#if wholeTarget}
      <div class="per-goal">
        <p>
          Questions, intents and observations are kept per goal. Pick a goal to
          see them here.
        </p>
        <button type="button" class="pick" onclick={onpickgoal}>
          <IconGoal width="12" height="12" aria-hidden="true" />Pick a goal
        </button>
      </div>
    {/if}
  </div>
</aside>

<style>
  .sheet {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 5;
    width: 480px;
    max-width: 100%;
    overflow-y: auto;
    background: var(--bg-base);
    box-shadow: var(--shadow-sheet);
    animation: slide-in var(--dur-panel) var(--ease-panel);
  }
  @media (max-width: 999px) {
    .sheet {
      max-width: 92%;
    }
  }
  @keyframes slide-in {
    from {
      transform: translateX(100%);
    }
  }
  .inner {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 16px 18px;
  }
  .crumbs {
    position: relative;
    overflow-x: auto;
    scrollbar-width: none;
    mask-image: linear-gradient(to left, transparent, #000 28px);
  }
  .crumbs ol {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    padding: 0 28px 0 0;
    list-style: none;
    white-space: nowrap;
  }
  .crumbs li {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .crumb {
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-mono);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
    cursor: pointer;
    white-space: nowrap;
  }
  .crumb:hover {
    color: var(--text-base);
  }
  .crumb.current {
    color: var(--text-base);
    font-weight: 500;
    text-decoration: none;
    cursor: default;
  }
  .sep {
    color: var(--text-faint);
    font: 400 12px/18px var(--font-mono);
  }
  .title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  h2 {
    margin: 0;
    min-width: 0;
    overflow: hidden;
    font: 600 16px/22px var(--font-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .grow {
    flex: 1;
  }
  .title-row :global(.copy) {
    width: 26px;
    height: 26px;
  }
  .close {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .close:hover {
    background: var(--overlay-hover);
    color: var(--icon-base);
  }
  .close:focus-visible,
  .crumb:focus-visible,
  .pick:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .path {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 6px 6px 6px 10px;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    background: var(--bg-deep);
  }
  .path code {
    flex: 1;
    min-width: 0;
    color: var(--text-base);
    font: 400 12px/18px var(--font-mono);
    overflow-wrap: anywhere;
  }
  section {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .section-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  h3 {
    margin: 0;
    color: var(--text-muted);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .count {
    color: var(--text-muted);
    font: 500 11px/16px var(--font-mono);
  }
  .empty {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .empty.failed {
    color: var(--state-fg-danger);
  }
  .cards,
  .constraints {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-layer-01);
  }
  .lead {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 8px;
  }
  .text {
    flex: 1;
    min-width: 160px;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    text-wrap: pretty;
  }
  .pill {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 4px;
    height: 20px;
    padding: 0 7px;
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    background: transparent;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .pill.dashed {
    border-style: dashed;
  }
  .pill.warning {
    border-color: var(--state-border-warning);
    color: var(--state-fg-warning);
  }
  .pill.success {
    border-color: var(--state-border-success);
    color: var(--state-fg-success);
  }
  .pill.info {
    border-color: var(--state-border-info);
    color: var(--state-fg-info);
  }
  .glyph {
    font: 600 11px/1 var(--font-mono);
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .mono {
    font: 500 12px/16px var(--font-mono);
  }
  .request {
    color: var(--text-base);
  }
  .dot {
    color: var(--text-faint);
  }
  .constraints li {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
  }
  .tiles {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .tile {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-layer-01);
  }
  .tile-label {
    color: var(--text-muted);
    font: 600 10px/14px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .tile-number {
    color: var(--text-base);
    font: 600 20px/28px var(--font-mono);
  }
  .tile-below {
    color: var(--text-muted);
    font: 400 11px/16px var(--font-mono);
  }
  .per-goal {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
    padding: 12px 14px;
    border: 1px dashed var(--border-strong);
    border-radius: 8px;
  }
  .per-goal p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .pick {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 10px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .pick:hover {
    background: var(--overlay-hover);
  }
</style>
