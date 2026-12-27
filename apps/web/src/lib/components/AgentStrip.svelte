<script lang="ts">
  /**
   * The agents of a planner round, in one row (A25 S5, S6, S13): a mark and a name each,
   * scrolled sideways and never wrapped, with a fade on the side that has more.
   *
   * What the row leaves out — the definition, what the agent ran on, its brief, what it was
   * given, why it did not run — is in the details that hover or the keyboard opens over the
   * transcript. They are a peek: the selected agent does not change. A touch screen has no
   * hover, so a button at the end opens them for the selected agent.
   *
   * A tablist with manual selection: the arrows, Home and End move focus and with it the
   * details, Enter selects, Esc closes the details.
   */
  import type { HarnessInstanceView, RoundStageView } from "@bit/contracts";
  import { onDestroy, type Snippet } from "svelte";

  import { IconAngleRight, IconInfoCircle } from "../icons";
  import {
    agentFacts,
    agentReason,
    agentStatus,
    stageLabel,
  } from "../plannerView.svelte";
  import AgentMark from "./AgentMark.svelte";

  let {
    stages,
    selected,
    harnesses,
    live,
    onpick,
    children,
  }: {
    stages: readonly RoundStageView[];
    selected: RoundStageView | undefined;
    harnesses: readonly HarnessInstanceView[];
    /** The round is running. */
    live: boolean;
    onpick: (stage: RoundStageView) => void;
    /** What stands at the end of the row, before the details button. */
    children?: Snippet;
  } = $props();

  /** Long enough to cross the row without opening anything, short enough to reach the box. */
  const HOVER_MS = 180;
  const WIDTH = 320;

  let root: HTMLElement | undefined = $state();
  let scroller: HTMLElement | undefined = $state();
  /** The agent whose details are open, and how they were opened. */
  let open = $state<
    { readonly stage: number; readonly by: "row" | "info" } | undefined
  >(undefined);
  let left = $state(0);
  let shown = $derived(stages.find((each) => each.stage === open?.stage));
  let timer: ReturnType<typeof setTimeout> | undefined;

  const later = (run: () => void): void => {
    clearTimeout(timer);
    timer = setTimeout(run, HOVER_MS);
  };
  onDestroy(() => {
    clearTimeout(timer);
  });

  const close = (): void => {
    clearTimeout(timer);
    open = undefined;
  };
  /** Opens an agent's details under its entry, inside the row's width. */
  const peek = (stage: number, entry: HTMLElement): void => {
    clearTimeout(timer);
    const from = root?.getBoundingClientRect();
    if (from !== undefined)
      left = Math.max(
        12,
        Math.min(
          entry.getBoundingClientRect().left - from.left,
          from.width - WIDTH - 12,
        ),
      );
    open = { stage, by: "row" };
  };

  /* ── The fade ── */
  let more = $state({ before: false, after: false });
  const measure = (): void => {
    if (scroller === undefined) return;
    const { scrollLeft, clientWidth, scrollWidth } = scroller;
    more = {
      before: scrollLeft > 1,
      after: scrollLeft + clientWidth < scrollWidth - 1,
    };
  };
  $effect(() => {
    void stages;
    if (scroller === undefined) return;
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(scroller);
    return () => {
      seen.disconnect();
    };
  });
  const intoView = (entry: HTMLElement) =>
    entry.scrollIntoView?.({ block: "nearest", inline: "nearest" });

  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && open !== undefined) {
      event.preventDefault();
      close();
      return;
    }
    const entries = [
      ...(scroller?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []),
    ];
    const at = entries.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    const to =
      event.key === "ArrowRight"
        ? (at + 1) % entries.length
        : event.key === "ArrowLeft"
          ? (at - 1 + entries.length) % entries.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? entries.length - 1
              : undefined;
    const entry = to === undefined ? undefined : entries[to];
    const stage = to === undefined ? undefined : stages[to];
    if (entry === undefined || stage === undefined) return;
    event.preventDefault();
    entry.focus();
    intoView(entry);
    peek(stage.stage, entry);
  };
</script>

<svelte:window
  onpointerdown={(event) => {
    if (open === undefined) return;
    if (event.target instanceof Node && root?.contains(event.target)) return;
    close();
  }}
  onkeydown={(event) => {
    // Opened by hover, with focus elsewhere.
    if (event.key !== "Escape" || open === undefined) return;
    event.preventDefault();
    close();
  }}
/>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="strip" bind:this={root} onkeydown={onKey}>
  <div
    class={["scroller", more.before && "before", more.after && "after"]}
    bind:this={scroller}
    onscroll={() => {
      measure();
      // The entry has moved from over its details.
      if (open?.by === "row" && document.activeElement === document.body)
        close();
    }}
  >
    <div class="stepper" role="tablist" aria-label="Agents of this round">
      {#each stages as each, at (each.stage)}
        {@const status = agentStatus(each)}
        {@const chosen = each.stage === selected?.stage}
        {@const name = stageLabel(each, stages)}
        {#if at > 0}
          <span class="chev" aria-hidden="true"
            ><IconAngleRight width="9" height="9" /></span
          >
        {/if}
        <button
          type="button"
          role="tab"
          id="stage-step-{each.stage}"
          class={["step", chosen && "chosen"]}
          aria-label="{name}, {status.word}"
          aria-selected={chosen}
          aria-controls="stage-panel"
          aria-describedby={open?.stage === each.stage
            ? "agent-details"
            : undefined}
          tabindex={chosen ? 0 : -1}
          {@attach chosen ? intoView : undefined}
          onpointerenter={(event) => {
            if (event.pointerType === "touch") return;
            const entry = event.currentTarget;
            later(() => {
              peek(each.stage, entry);
            });
          }}
          onpointerleave={() => {
            later(close);
          }}
          onfocus={(event) => {
            if (event.currentTarget.matches(":focus-visible"))
              peek(each.stage, event.currentTarget);
          }}
          onblur={() => {
            if (open?.by === "row") close();
          }}
          onclick={() => {
            close();
            onpick(each);
          }}
        >
          <AgentMark mark={status.mark} />
          <span class="step-name">{name}</span>
          {#if status.loud}<span class={["step-word", status.mark]}
              >{status.word}</span
            >{/if}
        </button>
      {/each}
    </div>
  </div>

  {@render children?.()}
  {#if selected !== undefined}
    {@const picked = selected}
    <button
      type="button"
      class="info"
      aria-label="Details of {stageLabel(picked, stages)}"
      aria-expanded={open?.by === "info"}
      onclick={() => {
        clearTimeout(timer);
        open =
          open?.by === "info" ? undefined : { stage: picked.stage, by: "info" };
      }}><IconInfoCircle width="16" height="16" aria-hidden="true" /></button
    >
  {/if}

  {#if shown !== undefined && open !== undefined}
    {@const status = agentStatus(shown)}
    <!-- Over the transcript. The pointer may go into it, to read on or to copy. -->
    <div
      id="agent-details"
      class={["details", open.by]}
      role="tooltip"
      style:left={open.by === "row" ? `${String(left)}px` : undefined}
      onpointerenter={() => {
        clearTimeout(timer);
      }}
      onpointerleave={() => {
        if (open?.by === "row") later(close);
      }}
    >
      <p class="head">
        <span class="name">{stageLabel(shown, stages)}</span>
        <AgentMark mark={status.mark} />
        <span class={["word", status.mark]}>{status.word}</span>
      </p>
      <p class="reason">{agentReason(shown, stages, live, Date.now())}</p>
      {#if shown.brief !== ""}<p class="brief">{shown.brief}</p>{/if}
      <dl>
        {#each agentFacts(shown, stages, harnesses) as fact (fact.label)}
          <dt>{fact.label}</dt>
          <dd>
            {fact.value}{#if fact.asked !== undefined}<span class="asked"
                >{" "}asked for {fact.asked}</span
              >{/if}
          </dd>
        {/each}
      </dl>
    </div>
  {/if}
</div>

<style>
  .strip {
    position: relative;
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
    height: 32px;
    padding: 0 12px 0 11px;
    box-sizing: border-box;
    border-bottom: 1px solid var(--border-base);
  }
  .scroller {
    flex: 1;
    min-width: 0;
    overflow: auto hidden;
    scrollbar-width: none;
    --before: #000;
    --after: #000;
    mask-image: linear-gradient(
      90deg,
      var(--before),
      #000 40px,
      #000 calc(100% - 40px),
      var(--after)
    );
  }
  .scroller::-webkit-scrollbar {
    display: none;
  }
  .scroller.before {
    --before: transparent;
  }
  .scroller.after {
    --after: transparent;
  }
  .stepper {
    display: flex;
    align-items: center;
    gap: 2px;
    width: max-content;
    padding: 2px;
  }
  .chev {
    display: inline-flex;
    flex: none;
    color: var(--icon-faint, var(--text-faint));
  }
  .step {
    display: flex;
    flex: none;
    align-items: center;
    gap: 7px;
    height: 24px;
    padding: 0 9px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    white-space: nowrap;
    cursor: pointer;
    /* Brought into view with its neighbours showing. */
    scroll-margin-inline: 96px;
  }
  .step:hover {
    background: var(--overlay-hover);
  }
  .step.chosen {
    background: var(--bg-layer-02);
    color: var(--text-base);
    font-weight: 530;
  }
  .step:focus-visible,
  button.info:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -1px;
  }
  .step-word,
  .word {
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
  }
  .step-word.failed,
  .step-word.refused,
  .word.failed,
  .word.refused {
    color: var(--state-fg-danger);
  }
  .step-word.unchecked,
  .word.unchecked {
    color: var(--state-fg-warning);
  }
  button.info {
    display: none;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;
  }
  .details {
    position: absolute;
    top: calc(100% - 2px);
    z-index: 20;
    display: flex;
    flex-direction: column;
    gap: 9px;
    width: 320px;
    max-height: min(420px, 60vh);
    padding: 12px 14px 13px;
    overflow: auto;
    box-sizing: border-box;
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    background: var(--bg-deep);
    box-shadow: 0 16px 40px rgb(0 0 0 / 0.5);
  }
  .details.info {
    right: 12px;
  }
  p,
  dl {
    margin: 0;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .name {
    flex: 1;
    color: var(--text-base);
    font: 530 13px/18px var(--font-sans);
  }
  .reason {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .brief {
    color: var(--text-base);
    font: 400 13px/19px var(--font-sans);
    text-wrap: pretty;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  dl {
    display: grid;
    grid-template-columns: 76px minmax(0, 1fr);
    gap: 3px 10px;
  }
  dt {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  dd {
    margin: 0;
    color: var(--text-base);
    font: 400 12px/18px var(--font-mono);
    overflow-wrap: anywhere;
  }
  .asked {
    display: block;
    color: var(--text-muted);
  }
  /* Nothing can be hovered on a touch screen, at any width. */
  @media (hover: none), (max-width: 900px) {
    button.info {
      display: flex;
    }
  }
  /* A tablet's row is touched. */
  @media (max-width: 900px) {
    .strip {
      height: 44px;
    }
    .step {
      height: 40px;
    }
    .step.chosen {
      border-radius: 0;
      background: transparent;
      box-shadow: inset 0 -2px 0 var(--text-base);
    }
    button.info {
      width: 44px;
      height: 44px;
    }
  }
</style>
