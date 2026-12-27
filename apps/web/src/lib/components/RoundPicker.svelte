<script lang="ts">
  /**
   * The Planner tab's rounds in a dropdown (A23, round plannerdrop). Its trigger is the open
   * round's heading: number, state and date. The menu holds one card per round, newest
   * first, then "Show older rounds" while the goal has more than were read, and a link to
   * every planner session under the list.
   *
   * **Keyboard**, as the app's menus: Enter or Down opens it on the open round's card; Up,
   * Down, Home and End move; Enter picks; Esc and a pick go back to the trigger. "Show older
   * rounds" keeps the menu open and moves on to the first round it brought.
   */
  import type { PlanRoundView } from "@bit/contracts";
  import { tick } from "svelte";

  import type { App } from "../app.svelte";
  import { ageText, whenText } from "../goalFormat";
  import { IconAngleDown, IconCheck, IconClose, IconWarning } from "../icons";
  import { applyPlace, pathOf } from "../place";
  import { routedInApp } from "../placeLink";
  import {
    roundEndWord,
    roundProgress,
    roundShape,
    roundStartedBy,
  } from "../plannerView.svelte";
  import When from "./When.svelte";

  let {
    app,
    rounds,
    selected,
    more,
    readingOlder,
    onolder,
    onpick,
  }: {
    app: App;
    /** Newest first. */
    rounds: readonly PlanRoundView[];
    /** The open round; undefined when the address names one the goal does not have. */
    selected: PlanRoundView | undefined;
    /** The goal has older rounds than these. */
    more: boolean;
    readingOlder: boolean;
    /** Reads one more page of older rounds. */
    onolder: () => Promise<void>;
    onpick: (roundId: string) => void;
  } = $props();

  const number = new Intl.NumberFormat();
  /** The list's foot: every planner session, on Agent sessions. */
  let sessionsPlace = $derived({
    kind: "section" as const,
    targetId: app.viewTargetId,
    section: "agent-sessions" as const,
  });

  let open = $state(false);
  let root = $state<HTMLElement | undefined>(undefined);
  let trigger = $state<HTMLButtonElement | undefined>(undefined);
  let menu = $state<HTMLElement | undefined>(undefined);

  /** Focus on the open round's heading. */
  export const focus = (): void => trigger?.focus();

  const entries = (): HTMLElement[] => [
    ...(menu?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []),
  ];

  const show = async (): Promise<void> => {
    open = true;
    await tick();
    (
      menu?.querySelector<HTMLElement>('[aria-checked="true"]') ?? entries()[0]
    )?.focus();
  };
  const close = (refocus: boolean): void => {
    open = false;
    if (refocus) focus();
  };

  const onTriggerKey = (event: KeyboardEvent): void => {
    if (event.key !== "ArrowDown" || open) return;
    event.preventDefault();
    void show();
  };

  const onMenuKey = (event: KeyboardEvent): void => {
    const all = entries();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const move = (to: number): void => {
      event.preventDefault();
      all.at(to % all.length)?.focus();
    };
    switch (event.key) {
      case "ArrowDown":
        move(at + 1);
        break;
      case "ArrowUp":
        move(at - 1);
        break;
      case "Home":
        move(0);
        break;
      case "End":
        move(-1);
        break;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        close(true);
        break;
      case "Tab":
        // From the trigger on, so that Tab leaves the menu for what is beside it.
        close(true);
        break;
    }
  };

  const showOlder = async (): Promise<void> => {
    if (readingOlder) return;
    const last = rounds.at(-1)?.roundId;
    await onolder();
    await tick();
    const active = document.activeElement;
    // Only when the operator is still where they asked for them.
    if (
      active !== null &&
      active !== document.body &&
      !active.classList.contains("older")
    )
      return;
    const first = rounds[rounds.findIndex((each) => each.roundId === last) + 1];
    if (first !== undefined)
      menu
        ?.querySelector<HTMLElement>(
          `[data-round-id="${CSS.escape(first.roundId)}"]`,
        )
        ?.focus();
  };
</script>

<svelte:window
  onpointerdown={(event) => {
    if (!open) return;
    if (event.target instanceof Node && root?.contains(event.target)) return;
    close(false);
  }}
/>

{#snippet mark(round: PlanRoundView)}
  <span class="round-icon" aria-hidden="true">
    {#if round.status === "running"}
      <span class="live-dot"></span>
    {:else if round.status === "interrupted"}
      <IconClose width="11" height="11" />
    {:else if round.stopped !== null}
      <span class="refused"><IconWarning width="11" height="11" /></span>
    {:else if round.status === "uncertain"}
      <span class="unsure">?</span>
    {:else}
      <IconCheck width="11" height="11" />
    {/if}
  </span>
{/snippet}

<div class="picker" bind:this={root}>
  <h3>
    <button
      type="button"
      class="trigger"
      bind:this={trigger}
      aria-haspopup="menu"
      aria-expanded={open}
      onkeydown={onTriggerKey}
      onclick={() => (open ? close(true) : void show())}
    >
      {#if selected === undefined}
        <span class="round-name">Rounds</span>
      {:else}
        {@render mark(selected)}
        <span class="round-name">Round {selected.number}</span>
        {#if selected.status === "running"}
          <span
            class="round-status running"
            title="Started {whenText(selected.startedAt)}">running now</span
          >
        {:else}
          <span class="round-status"
            >{roundEndWord(selected)}
            <When at={selected.endedAt ?? selected.startedAt} /></span
          >
        {/if}
      {/if}
      <IconAngleDown width="12" height="12" aria-hidden="true" />
    </button>
  </h3>

  {#if open}
    <div
      class="menu"
      role="menu"
      aria-label="Planner rounds"
      tabindex="-1"
      bind:this={menu}
      onkeydown={onMenuKey}
    >
      <div class="rounds" role="none">
        {#each rounds as round (round.roundId)}
          {@const chosen = round.roundId === selected?.roundId}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={chosen}
            class={["round", chosen && "chosen"]}
            data-round-id={round.roundId}
            tabindex="-1"
            title={roundStartedBy(round) === ""
              ? undefined
              : `Started by ${roundStartedBy(round)}`}
            onclick={() => {
              close(true);
              onpick(round.roundId);
            }}
          >
            <span class="round-head">
              {@render mark(round)}
              <span class="round-name">Round {round.number}</span>
              <span class={["round-status", round.status]}
                >{roundEndWord(round)}</span
              >
              <span class="when" title={whenText(round.startedAt)}
                >{ageText(round.startedAt)}</span
              >
            </span>
            <span class="round-line">
              <span class="strip" aria-hidden="true">
                {#if round.stages.length === 0}
                  <span class="segment done"></span>
                {:else}
                  {#each round.stages as each (each.stage)}
                    <span class={["segment", each.status]}></span>
                  {/each}
                {/if}
              </span>
              <span class="round-shape">{roundShape(round)}</span>
            </span>
            {#if round.nothingNew === true}
              <span class="round-line">
                <span class="nothing-new">Nothing new</span>
                <span class="round-progress quiet"
                  >{roundProgress(round).replace(
                    /^Nothing new(,| ·) /u,
                    "",
                  )}</span
                >
              </span>
            {:else}
              <span class="round-line round-progress"
                >{roundProgress(round)}</span
              >
            {/if}
          </button>
        {/each}
        {#if more}
          <!-- The newest rounds only (goal port G2, G1 review L4): older ones on request. -->
          <button
            type="button"
            role="menuitem"
            class="older"
            tabindex="-1"
            aria-disabled={readingOlder}
            onclick={() => void showOlder()}
          >
            {readingOlder ? "Loading older rounds…" : "Show older rounds"}
            <span class="older-count"
              >The newest {number.format(rounds.length)} of {number.format(
                app.planRoundsTotal,
              )} rounds.</span
            >
          </button>
        {/if}
      </div>
      <p class="foot" role="none">
        <a
          role="menuitem"
          tabindex="-1"
          href={pathOf(sessionsPlace)}
          onclick={(event) => {
            if (!routedInApp(event)) return;
            event.preventDefault();
            void applyPlace(app, sessionsPlace);
          }}>All planner sessions</a
        >
        <span>· in Agent sessions</span>
      </p>
    </div>
  {/if}
</div>

<style>
  .picker {
    position: relative;
    flex: none;
    min-width: 0;
  }
  h3 {
    margin: 0;
    font: inherit;
  }
  .trigger {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 30px;
    padding: 0 10px;
    box-sizing: border-box;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    white-space: nowrap;
    cursor: pointer;
  }
  .trigger:hover {
    background: var(--overlay-hover);
  }
  .trigger[aria-expanded="true"] {
    background: var(--bg-layer-02);
  }
  .trigger > :global(svg) {
    color: var(--icon-muted);
  }
  .trigger:focus-visible,
  .foot a:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .menu {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    z-index: 20;
    width: min(352px, calc(100vw - 40px));
    box-sizing: border-box;
    overflow: hidden;
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    background: var(--bg-deep);
    box-shadow: 0 16px 40px rgb(0 0 0 / 0.5);
  }
  /* Five cards, then it scrolls; less in a low window, so the foot stays on screen. */
  .rounds {
    display: flex;
    flex-direction: column;
    max-height: min(412px, calc(100dvh - 240px));
    padding: 6px;
    box-sizing: border-box;
    overflow: auto;
  }
  .round {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 5px;
    width: 100%;
    min-height: 80px;
    padding: 10px 12px;
    box-sizing: border-box;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    text-align: left;
    font: inherit;
    cursor: pointer;
  }
  .round:hover,
  .older:hover {
    background: var(--overlay-hover);
  }
  .round.chosen {
    background: var(--bg-layer-01);
  }
  .round:focus-visible,
  .older:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .round-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .round-icon {
    display: inline-flex;
    flex: none;
    justify-content: center;
    width: 11px;
    color: var(--icon-muted);
  }
  .refused {
    display: inline-flex;
    color: var(--state-fg-warning);
  }
  .unsure {
    font: 600 12px/11px var(--font-sans);
  }
  .live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--running-fg);
    animation: pulse 1.4s ease-in-out infinite;
  }
  .round-name {
    white-space: nowrap;
    font: 530 13px/18px var(--font-sans);
  }
  .round-status {
    font: 400 12px/16px var(--font-sans);
    color: var(--text-muted);
  }
  .round-status.running {
    color: var(--running-fg);
  }
  /*
    "butler + 5 stages · 1 skipped" beside a 140px strip can be wider than the card (ST3b-1
    review 1, L3). So the strip gives way first, down to 56px, and when the words still do
    not fit they go under it.
  */
  .round-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 10px;
    min-width: 0;
    padding-left: 19px;
  }
  .nothing-new {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 6px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 4px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .when {
    margin-left: auto;
    font: 400 11px/16px var(--font-mono);
    color: var(--text-faint);
    white-space: nowrap;
  }
  /* A9 H3's strip: up to 140px of 4px segments; done muted, running green (decision 6). */
  .strip {
    display: flex;
    flex: 1 1 56px;
    gap: 3px;
    max-width: 140px;
  }
  .segment {
    flex: 1;
    height: 4px;
    border-radius: 2px;
    background: var(--border-base);
  }
  .segment.done {
    background: var(--icon-muted);
  }
  .segment.running {
    background: var(--running-fg);
    animation: pulse 1.4s ease-in-out infinite;
  }
  .segment.waiting,
  .segment.not_run {
    background: var(--border-base);
  }
  .segment.skipped {
    background: transparent;
    border: 1px dashed var(--state-fg-warning, var(--text-muted));
  }
  .segment.interrupted {
    background: var(--state-fg-danger);
  }
  @keyframes pulse {
    50% {
      opacity: 0.45;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .segment.running,
    .live-dot {
      animation: none;
    }
  }
  .round-shape {
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .round-progress {
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
  }
  .round-progress.quiet {
    padding: 0;
    color: var(--text-muted);
    font-family: var(--font-sans);
  }
  .older {
    display: flex;
    flex: none;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    padding: 10px 12px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .older[aria-disabled="true"] {
    color: var(--text-muted);
    cursor: default;
  }
  .older-count {
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  .foot {
    display: flex;
    align-items: center;
    gap: 4px;
    min-height: 41px;
    margin: 0;
    padding: 0 14px;
    box-sizing: border-box;
    border-top: 1px solid var(--border-muted);
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  .foot a {
    color: var(--text-muted);
    font-size: 12px;
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  /* A tablet's rows are touched (A23, R7). */
  @media (max-width: 900px) {
    .trigger {
      height: 44px;
      padding: 0 14px;
    }
  }
</style>
