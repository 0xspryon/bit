<script lang="ts">
  /**
   * One time an option was set (round contexts4): what to, by whom and when, with the
   * operator's words where the goal agent set it, and a link to the chat they were said in.
   */
  import { RECORDED_OPTION_LABELS, type OptionSetView } from "@bit/contracts";

  import { agoText } from "../observationsText";
  import { pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";

  let {
    set,
    targetId,
    now,
    onplace,
  }: {
    set: OptionSetView;
    targetId: string;
    now: number;
    onplace: (place: Place) => void;
  } = $props();

  const by = $derived(set.setBy);
  const chat = $derived<Place | undefined>(
    by.by === "goal_agent"
      ? {
          kind: "goal",
          targetId,
          goalId: by.goalId,
          tab: "chat",
          session: by.goalSessionId,
        }
      : undefined,
  );
</script>

<div class="set">
  <p class="head">
    <span
      ><b
        >{set.option === null
          ? "Follows the target"
          : RECORDED_OPTION_LABELS[set.option]}</b
      >
      ·
      {#if chat === undefined}you{:else}the goal agent, from
        <a
          href={pathOf(chat)}
          onclick={(event) => {
            if (!routedInApp(event)) return;
            event.preventDefault();
            onplace(chat);
          }}>the goal chat</a
        >{/if}</span
    >
    <span class="when">{agoText(set.setAt, now)}</span>
  </p>
  {#if by.by === "goal_agent"}<p class="words">“{by.words}”</p>{/if}
</div>

<style>
  .set {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
  }
  .when {
    flex: none;
  }
  b {
    color: var(--text-base);
    font-weight: 600;
  }
  a {
    color: inherit;
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  a:hover {
    text-decoration-color: currentColor;
  }
  a:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
</style>
