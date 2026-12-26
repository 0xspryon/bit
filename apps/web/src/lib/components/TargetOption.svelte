<script lang="ts">
  /**
   * What agents may do with what they reach through the target's in-scope hosts, on the
   * Scope page (round contexts4, A24 R10). Report only until it is changed; each service can
   * have an option of its own, in the Surface graph's panel.
   *
   * A pick is sent at once, as in that panel: the arrow keys only move, Space or a press
   * picks, and a refusal is said under it.
   */
  import {
    SERVICE_OPTIONS,
    SERVICE_OPTION_LABELS,
    SERVICE_OPTION_SENTENCES,
  } from "@bit/contracts";

  import { IconWarning } from "../icons";
  import { pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
  import { moveInRadios } from "../radioKeys";
  import { REACHED_TOKEN } from "../surfaceReached";
  import type { TargetOptionState } from "../targetOption.svelte";
  import Button from "./Button.svelte";
  import OptionSetLine from "./OptionSetLine.svelte";
  import RadioDot from "./RadioDot.svelte";

  let {
    option,
    targetId,
    onplace,
  }: {
    option: TargetOptionState;
    targetId: string;
    onplace: (place: Place) => void;
  } = $props();

  const view = $derived(option.view);
  const chosen = $derived(option.setting ?? view?.target.option);
  /** Read once per answer, so the time does not tick under the reader. */
  const now = $derived.by(() => {
    void view;
    return Date.now();
  });
  const counts = $derived(option.counts);
  const none = $derived((view?.contexts.length ?? 0) === 0);
  const graphPlace = $derived<Place>({
    kind: "surface",
    targetId,
    query: REACHED_TOKEN,
  });
</script>

<section aria-labelledby="target-option">
  <h2 id="target-option">Reached through in-scope hosts</h2>
  <p class="lead">
    What agents may do with a service or files they reach through a bug in a
    host that is in scope. Each one can have its own option instead.
  </p>

  {#if view === undefined}
    {#if option.failed}
      <div class="failed">
        <p class="lead" role="alert">This could not be read.</p>
        <Button size="sm" onclick={() => void option.refresh()}
          >Try again</Button
        >
      </div>
    {:else}
      <p class="lead" role="status">Reading what agents may do…</p>
    {/if}
  {:else}
    <div
      class="choices"
      role="radiogroup"
      aria-labelledby="target-option"
      tabindex="-1"
      onkeydown={moveInRadios}
    >
      {#each SERVICE_OPTIONS as each (each)}
        <button
          type="button"
          role="radio"
          aria-checked={chosen === each}
          tabindex={chosen === each ? 0 : -1}
          onclick={() => void option.set(each)}
        >
          <RadioDot on={chosen === each} />
          <span class="name">{SERVICE_OPTION_LABELS[each]}</span>
          <span class="says">{SERVICE_OPTION_SENTENCES[each]}</span>
        </button>
      {/each}
    </div>
    {#if option.refusal !== ""}
      <p class="refusal" role="alert">
        <IconWarning
          width="13"
          height="13"
          aria-hidden="true"
        />{option.refusal}
      </p>
    {/if}
    {#if view.target.lastSet !== null}
      <OptionSetLine set={view.target.lastSet} {targetId} {now} {onplace} />
    {/if}
    <p class="counts">
      {#if none}
        Nothing reached through a host yet.
      {:else}
        {counts.follow}
        {counts.follow === 1 ? "follows" : "follow"} this.
        {#if counts.own > 0}{counts.own}
          {counts.own === 1 ? "has its own option." : "have their own option."}
        {/if}
        {#if counts.front > 0}{counts.front}
          {counts.front === 1
            ? "is limited by the service in front of it."
            : "are limited by the service in front of them."}
        {/if}
        {#if counts.scope > 0}{counts.scope}
          {counts.scope === 1 ? "goes" : "go"} by the lists above.
        {/if}
        <a
          href={pathOf(graphPlace)}
          onclick={(event) => {
            if (!routedInApp(event)) return;
            event.preventDefault();
            onplace(graphPlace);
          }}>Show them in the graph</a
        >
      {/if}
    </p>
    <p class="lead">
      Running workers are told when you change it. <b
        >These are instructions to the agents: bit does not block requests.</b
      >
    </p>
  {/if}
</section>

<style>
  section {
    display: flex;
    flex-direction: column;
    gap: 12px;
    max-width: 820px;
  }
  h2,
  p {
    margin: 0;
  }
  h2 {
    font: 600 16px/22px var(--font-sans);
    color: var(--text-base);
  }
  .lead,
  .counts {
    max-width: 760px;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
    text-wrap: pretty;
  }
  .counts,
  b {
    color: var(--text-base);
    font-weight: 400;
  }
  .choices {
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
  }
  button[role="radio"] {
    display: flex;
    align-items: center;
    gap: 14px;
    box-sizing: border-box;
    width: 100%;
    min-height: 52px;
    padding: 12px 18px;
    border: 0;
    background: none;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
    text-align: left;
    cursor: pointer;
  }
  button + button {
    border-top: 1px solid var(--border-base);
  }
  button[role="radio"]:first-child {
    border-radius: var(--radius-lg) var(--radius-lg) 0 0;
  }
  button[role="radio"]:last-child {
    border-radius: 0 0 var(--radius-lg) var(--radius-lg);
  }
  button[role="radio"]:hover {
    background: var(--overlay-hover);
  }
  button[aria-checked="true"],
  button[aria-checked="true"]:hover {
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  button[role="radio"]:focus-visible,
  a:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .name {
    flex: none;
    width: 120px;
    color: var(--text-base);
    font-weight: 600;
  }
  .says {
    min-width: 0;
  }
  a {
    color: var(--text-base);
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  a:hover {
    text-decoration-color: currentColor;
  }
  .failed {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
  }
  .refusal {
    display: flex;
    gap: 7px;
    color: var(--state-fg-danger);
    font: 400 12px/18px var(--font-sans);
  }
  .refusal :global(svg) {
    flex: none;
    margin-top: 3px;
  }
</style>
