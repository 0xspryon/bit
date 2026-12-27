<script lang="ts">
  /**
   * The Planner tab's views as one button (A25 S11, S15): at a tablet's width the switch does
   * not fit the first row, so the second has a button with the open view, and the others,
   * with their counts, in its menu.
   */
  import { tick } from "svelte";

  import { IconAngleDown, IconCheck } from "../icons";
  import type { StagePanel } from "../plannerView.svelte";

  let {
    views,
    view,
    onpick,
  }: {
    views: readonly { readonly id: StagePanel; readonly label: string }[];
    view: StagePanel;
    onpick: (view: StagePanel) => void;
  } = $props();

  let open = $state(false);
  let root: HTMLElement | undefined = $state();
  let trigger: HTMLButtonElement | undefined = $state();
  let label = $derived(views.find((each) => each.id === view)?.label ?? "");

  const entries = (): HTMLElement[] => [
    ...(root?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []),
  ];
  const show = async (): Promise<void> => {
    open = true;
    await tick();
    entries()[views.findIndex((each) => each.id === view)]?.focus();
  };
  const close = (): void => {
    open = false;
    trigger?.focus();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (!open) return;
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      close();
      return;
    }
    const all = entries();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const to =
      event.key === "ArrowDown"
        ? (at + 1) % all.length
        : event.key === "ArrowUp"
          ? (at - 1 + all.length) % all.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? all.length - 1
              : undefined;
    if (to === undefined) return;
    event.preventDefault();
    all[to]?.focus();
  };
</script>

<svelte:window
  onpointerdown={(event) => {
    if (!open) return;
    if (event.target instanceof Node && root?.contains(event.target)) return;
    open = false;
  }}
/>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="view-menu" bind:this={root} onkeydown={onKey}>
  <button
    type="button"
    class="trigger"
    bind:this={trigger}
    aria-haspopup="menu"
    aria-expanded={open}
    aria-label="View: {label}"
    onclick={() => {
      if (open) close();
      else void show();
    }}
    >{label}<IconAngleDown width="11" height="11" aria-hidden="true" /></button
  >
  {#if open}
    <div class="menu" role="menu" aria-label="View">
      {#each views as each (each.id)}
        <button
          type="button"
          role="menuitemradio"
          aria-checked={each.id === view}
          tabindex="-1"
          onclick={() => {
            onpick(each.id);
            close();
          }}
          ><span class="tick" aria-hidden="true"
            >{#if each.id === view}<IconCheck
                width="11"
                height="11"
              />{/if}</span
          >{each.label}</button
        >
      {/each}
    </div>
  {/if}
</div>

<style>
  .view-menu {
    position: relative;
    display: none;
    flex: none;
  }
  button {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 28px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    white-space: nowrap;
    cursor: pointer;
  }
  button:hover {
    background: var(--overlay-hover);
  }
  button:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .trigger {
    padding: 0 10px;
  }
  .menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 20;
    min-width: 200px;
    padding: 6px;
    box-sizing: border-box;
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    background: var(--bg-deep);
    box-shadow: 0 16px 40px rgb(0 0 0 / 0.5);
  }
  .menu button {
    width: 100%;
    padding: 0 10px;
  }
  .tick {
    display: inline-flex;
    width: 12px;
  }
  /* The Planner tab's own width (`PlannerTab.svelte`). */
  @container planner (max-width: 940px) {
    .view-menu {
      display: block;
    }
  }
  @media (max-width: 900px) {
    button {
      height: 44px;
    }
  }
</style>
