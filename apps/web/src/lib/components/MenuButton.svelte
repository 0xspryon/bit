<script lang="ts" module>
  /** One entry of a {@link MenuButton}'s menu. */
  export interface MenuItem {
    readonly id: string;
    readonly label: string;
    /** A second, quieter line under the label. */
    readonly hint?: string | undefined;
    /** Marks the entry that is the current value, with a check. */
    readonly current?: boolean | undefined;
    readonly disabled?: boolean | undefined;
    /** Why it is disabled, as its title. */
    readonly title?: string | undefined;
  }
</script>

<script lang="ts">
  /**
   * A button that opens a menu (A9 H4e's pattern): the goal list's New goal chevron and a
   * challenger's agent-definition pill.
   *
   * **Keyboard and focus are the whole of it.** `aria-haspopup="menu"` and `aria-expanded`
   * on the trigger; opening puts focus on the current entry (or the first); ArrowUp/Down,
   * Home and End move it; Enter or Space picks; Esc and Tab close, and Esc returns focus to
   * the trigger, as does a pick. A press outside closes without moving focus.
   */
  import type { Snippet } from "svelte";
  import { IconCheck } from "../icons";

  let {
    items,
    label,
    title,
    onpick,
    trigger,
    triggerClass = "",
    align = "start",
    width = 260,
    disabled = false,
  }: {
    items: readonly MenuItem[];
    /** The trigger's accessible name, and the menu's. */
    label: string;
    title?: string | undefined;
    onpick: (id: string) => void;
    /** What the trigger shows. */
    trigger: Snippet;
    triggerClass?: string;
    align?: "start" | "end";
    width?: number;
    disabled?: boolean;
  } = $props();

  let open = $state(false);
  let root = $state<HTMLElement | undefined>(undefined);
  let button = $state<HTMLButtonElement | undefined>(undefined);
  let menu = $state<HTMLElement | undefined>(undefined);

  const entries = (): HTMLButtonElement[] =>
    menu === undefined
      ? []
      : [
          ...menu.querySelectorAll<HTMLButtonElement>(
            'button[role^="menuitem"]:not(:disabled)',
          ),
        ];

  function close(refocus: boolean): void {
    open = false;
    if (refocus) button?.focus();
  }

  $effect(() => {
    if (!open || menu === undefined) return;
    const all = entries();
    const current =
      menu.querySelector<HTMLButtonElement>(
        'button[role^="menuitem"][aria-checked="true"]:not(:disabled)',
      ) ?? all[0];
    current?.focus();
  });

  function onkeydown(event: KeyboardEvent): void {
    const all = entries();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    const move = (to: number) => {
      event.preventDefault();
      all.at(((to % all.length) + all.length) % all.length)?.focus();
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
        move(all.length - 1);
        break;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        close(true);
        break;
      case "Tab":
        close(false);
        break;
    }
  }

  function pick(id: string): void {
    close(true);
    onpick(id);
  }
</script>

<svelte:window
  onpointerdown={(event) => {
    if (!open) return;
    if (root !== undefined && event.target instanceof Node) {
      if (root.contains(event.target)) return;
    }
    close(false);
  }}
/>

<span class="menu-root" bind:this={root}>
  <button
    bind:this={button}
    type="button"
    class={triggerClass}
    aria-haspopup="menu"
    aria-expanded={open}
    aria-label={label}
    {title}
    {disabled}
    onclick={() => (open = !open)}
    onkeydown={(event) => {
      if (event.key === "ArrowDown" && !open) {
        event.preventDefault();
        open = true;
      }
    }}
  >
    {@render trigger()}
  </button>
  {#if open}
    <div
      class={["menu", align]}
      role="menu"
      aria-label={label}
      style:width="{width}px"
      bind:this={menu}
      tabindex="-1"
      {onkeydown}
    >
      {#each items as item (item.id)}
        <button
          type="button"
          role={item.current === undefined ? "menuitem" : "menuitemradio"}
          class="item"
          aria-checked={item.current === undefined
            ? undefined
            : item.current
              ? "true"
              : "false"}
          disabled={item.disabled === true}
          title={item.title}
          onclick={() => pick(item.id)}
        >
          <span class="mark" aria-hidden="true">
            {#if item.current === true}<IconCheck width="12" height="12" />{/if}
          </span>
          <span class="text">
            <span class="label">{item.label}</span>
            {#if item.hint !== undefined}
              <span class="hint">{item.hint}</span>
            {/if}
          </span>
        </button>
      {/each}
    </div>
  {/if}
</span>

<style>
  .menu-root {
    position: relative;
    display: inline-flex;
  }
  .menu {
    position: absolute;
    top: calc(100% + 6px);
    z-index: 30;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 6px;
    border: 1px solid var(--border-base);
    border-radius: 10px;
    background: var(--bg-layer-01);
    box-shadow: var(--elevation-floating);
  }
  .menu.start {
    left: 0;
  }
  .menu.end {
    right: 0;
  }
  .item {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    width: 100%;
    padding: 7px 8px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    text-align: left;
    cursor: pointer;
  }
  .item:hover:not(:disabled),
  .item:focus-visible {
    background: var(--overlay-hover);
    outline: none;
  }
  .item:disabled {
    color: var(--text-faint);
    cursor: default;
  }
  .mark {
    display: inline-flex;
    flex: none;
    width: 12px;
    padding-top: 3px;
    color: var(--icon-base);
  }
  .text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .label {
    font: 500 13px/18px var(--font-sans);
  }
  .hint {
    color: var(--text-faint);
    font: 400 11px/15px var(--font-sans);
  }
</style>
