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
    /** A rule under this entry (A9 H4's status filter: under All statuses). */
    readonly separator?: boolean | undefined;
    /**
     * An agent definition's row (A10 T1): a word marked after the label (`new`, `changed`,
     * `file missing`), a label chip (`default`, `edited`, `custom`) and its file, right.
     */
    readonly mark?: string | undefined;
    /** The mark is a warning (`file missing`, `not offered`, `name claimed twice`). */
    readonly warn?: boolean | undefined;
    readonly badge?: string | undefined;
    readonly aside?: string | undefined;
  }

  /** A header row above the entries (A10 T1's "Challenger 5 · role: challenger"). */
  export interface MenuHeading {
    readonly label: string;
    readonly count?: number | undefined;
    readonly aside?: string | undefined;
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
  import { IconCheck, IconFolder, IconSearch } from "../icons";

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
    fixed = false,
    icon,
    heading,
    search,
    rows,
    pinned,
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
    /**
     * Places the menu against the viewport rather than its trigger's box (slice 5b): kept
     * inside the window at tablet width, and never clipped by a dialog body that scrolls.
     * It closes when anything scrolls or the window resizes, since it would no longer sit
     * under its trigger.
     */
    fixed?: boolean;
    /**
     * An entry's own mark, before its label (bug-forge C1, A9 H4/H4e/H4g): a status's mark
     * in the filter, an action's glyph in a row menu. A menu whose entries have no
     * `current` then has no check column.
     */
    icon?: Snippet<[MenuItem]> | undefined;
    /** A header row above the entries; not an entry, so the keys skip it. */
    heading?: MenuHeading | undefined;
    /**
     * A search field over the entries, with this placeholder (bug-forge C3, A9 H4/H6, A10
     * T1: "Search agents"): typing filters them by label and hint. The menu opens on it.
     */
    search?: string | undefined;
    /**
     * How many entries show before the list scrolls under a fade (A9 H6: five). Absent:
     * every entry shows, as before.
     */
    rows?: number | undefined;
    /** An entry pinned under the list, never filtered or scrolled away ("Open Agents settings…"). */
    pinned?: MenuItem | undefined;
  } = $props();

  let query = $state("");
  /** The entries the search leaves, in their order. */
  let shownItems = $derived.by(() => {
    const words = query.trim().toLowerCase();
    if (search === undefined || words === "") return items;
    return items.filter((item) =>
      `${item.label} ${item.hint ?? ""}`.toLowerCase().includes(words),
    );
  });
  let searchField = $state<HTMLInputElement | undefined>(undefined);
  /** Whether the scrolled list has more below its fold: the fade shows then. */
  let moreBelow = $state(false);
  const watchScroll = (list: HTMLElement) => {
    const update = () => {
      moreBelow = list.scrollTop + list.clientHeight < list.scrollHeight - 2;
    };
    update();
    list.addEventListener("scroll", update);
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(update);
    observer?.observe(list);
    return () => {
      list.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  };

  /** Where a `fixed` menu sits, from its trigger's box when it opens. */
  let place = $state<
    | {
        readonly top: number;
        readonly left: number;
        readonly maxHeight: number;
      }
    | undefined
  >(undefined);
  const placeMenu = (): void => {
    if (!fixed || button === undefined) return;
    const box = button.getBoundingClientRect();
    const wide = Math.min(width, window.innerWidth - 16);
    const left = align === "end" ? box.right - wide : box.left;
    const top = box.bottom + 6;
    place = {
      top,
      left: Math.max(8, Math.min(left, window.innerWidth - wide - 8)),
      maxHeight: Math.max(120, window.innerHeight - top - 8),
    };
  };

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
    if (!open || !fixed) return;
    // The menu's own scrolling (a long list) is not a reason to close it.
    const away = (event: Event): void => {
      if (event.target instanceof Node && menu?.contains(event.target)) return;
      close(false);
    };
    window.addEventListener("scroll", away, true);
    window.addEventListener("resize", away);
    return () => {
      window.removeEventListener("scroll", away, true);
      window.removeEventListener("resize", away);
    };
  });

  $effect(() => {
    if (!open || menu === undefined) return;
    // A searchable menu opens on its search field (A9 H6), emptied.
    if (search !== undefined) {
      query = "";
      searchField?.focus();
      return;
    }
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
    // From the search field, Down goes into the list and Enter picks the first entry.
    if (document.activeElement === searchField) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        all[0]?.focus();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const first = shownItems.find((item) => item.disabled !== true);
        if (first !== undefined) pick(first.id);
        return;
      }
      if (event.key !== "Escape" && event.key !== "Tab") return;
    }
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

{#snippet entryList()}
      {#each shownItems as item (item.id)}
        <button
          type="button"
          role={item.current === undefined ? "menuitem" : "menuitemradio"}
          class={["item", item.badge !== undefined && "definition"]}
          aria-checked={item.current === undefined
            ? undefined
            : item.current
              ? "true"
              : "false"}
          disabled={item.disabled === true}
          title={item.title}
          onclick={() => pick(item.id)}
        >
          {#if item.current !== undefined || icon === undefined}
            <span class="mark" aria-hidden="true">
              {#if item.current === true}<IconCheck
                  width="12"
                  height="12"
                />{/if}
            </span>
          {/if}
          {#if icon !== undefined}
            <span class="icon" aria-hidden="true">{@render icon(item)}</span>
          {/if}
          <span class="text">
            <span class="label"
              >{item.label}{#if item.mark !== undefined}<span
                  class={["item-mark", item.warn === true && "warn"]}
                  >{item.mark}</span
                >{/if}</span
            >
            {#if item.hint !== undefined}
              <span class="hint">{item.hint}</span>
            {/if}
          </span>
          {#if item.badge !== undefined}
            <span class="item-badge">{item.badge}</span>
          {/if}
          {#if item.aside !== undefined}
            <span class="item-aside">{item.aside}</span>
          {/if}
        </button>
        {#if item.separator === true}
          <span class="rule" role="separator"></span>
        {/if}
      {:else}
        {#if search !== undefined}
          <p class="none">Nothing matches.</p>
        {/if}
      {/each}
{/snippet}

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
    onclick={() => {
      if (!open) placeMenu();
      open = !open;
    }}
    onkeydown={(event) => {
      if (event.key === "ArrowDown" && !open) {
        event.preventDefault();
        placeMenu();
        open = true;
      }
    }}
  >
    {@render trigger()}
  </button>
  {#if open}
    <div
      class={["menu", fixed ? "fixed" : align]}
      role="menu"
      aria-label={label}
      style:width="{fixed ? Math.min(width, window.innerWidth - 16) : width}px"
      style:top={fixed && place !== undefined
        ? `${String(place.top)}px`
        : undefined}
      style:left={fixed && place !== undefined
        ? `${String(place.left)}px`
        : undefined}
      style:max-height={fixed && place !== undefined
        ? `${String(place.maxHeight)}px`
        : undefined}
      bind:this={menu}
      tabindex="-1"
      {onkeydown}
    >
      {#if heading !== undefined}
        <div class="heading" role="presentation">
          <span class="heading-label">{heading.label}</span>
          {#if heading.count !== undefined}
            <span class="heading-count">{heading.count}</span>
          {/if}
          <span class="heading-grow"></span>
          {#if heading.aside !== undefined}
            <span class="heading-aside">{heading.aside}</span>
          {/if}
        </div>
      {/if}
      {#if search !== undefined}
        <label class="search">
          <IconSearch width="12" height="12" aria-hidden="true" />
          <input
            bind:this={searchField}
            bind:value={query}
            type="search"
            placeholder={search}
            aria-label={search}
            autocomplete="off"
            spellcheck="false"
          />
        </label>
      {/if}
      {#if search !== undefined || rows !== undefined}
      <div
        class={[
          "list",
          rows !== undefined && "scrolls",
          rows !== undefined && moreBelow && "faded",
        ]}
        style:max-height={rows === undefined
          ? undefined
          : `calc(${String(rows)} * var(--menu-row, 50px) + ${String(rows - 1)} * 2px)`}
        {@attach rows === undefined ? undefined : watchScroll}
      >
        {@render entryList()}
      </div>
      {:else}
        {@render entryList()}
      {/if}
      {#if pinned !== undefined}
        <span class="rule" role="separator"></span>
        <button
          type="button"
          role="menuitem"
          class="item pinned"
          title={pinned.title}
          onclick={() => pick(pinned.id)}
        >
          <span class="icon" aria-hidden="true"
            ><IconFolder width="13" height="13" /></span
          >
          <span class="text"><span class="label">{pinned.label}</span></span>
          {#if pinned.aside !== undefined}
            <span class="pinned-aside">{pinned.aside}</span>
          {/if}
        </button>
      {/if}
    </div>
  {/if}
</span>

<style>
  .item-mark {
    display: inline-flex;
    align-items: center;
    height: 16px;
    margin-left: 8px;
    padding: 0 6px;
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    color: var(--text-base);
    font: 500 10px/14px var(--font-sans);
    vertical-align: 1px;
  }
  .item-mark.warn {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
  }
  .item-badge {
    flex: none;
    align-self: center;
    height: 18px;
    padding: 0 6px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 4px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
  }
  .item-aside {
    flex: none;
    align-self: center;
    max-width: 120px;
    overflow: hidden;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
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
  .menu.fixed {
    position: fixed;
    z-index: 1000;
    overflow-y: auto;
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
  .icon {
    display: inline-flex;
    flex: none;
    justify-content: center;
    width: 14px;
    padding-top: 2px;
    color: var(--icon-muted);
  }
  .rule {
    height: 1px;
    margin: 4px 0;
    background: var(--border-muted);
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
  /* An agent definition's row (A10 T1): the name in mono, the description on one line. */
  .definition .text {
    flex: 1;
  }
  .definition .label {
    font: 500 12.5px/18px var(--font-mono);
  }
  .definition .hint {
    overflow: hidden;
    color: var(--text-muted);
    font-size: 12px;
    line-height: 16px;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  /* The search field over a definition menu (A9 H6): the menu opens on it. */
  .search {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 32px;
    margin: 0 0 4px;
    padding: 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    color: var(--icon-muted);
  }
  .search:focus-within {
    border-color: var(--border-strong);
  }
  .search input {
    flex: 1;
    min-width: 0;
    border: 0;
    background: transparent;
    color: var(--text-base);
    font: 400 12.5px/18px var(--font-sans);
    outline: none;
  }
  .search input::placeholder {
    color: var(--text-faint);
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  /* Five rows in view, the rest scrolling under a fade (A9 H6). */
  .list.scrolls {
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .list.faded {
    mask-image: linear-gradient(to bottom, #000 calc(100% - 28px), transparent);
  }
  .none {
    margin: 0;
    padding: 10px;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .item.pinned {
    align-items: center;
  }
  .pinned-aside {
    flex: none;
    margin-left: auto;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  .heading {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--border-base);
  }
  .heading-label {
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .heading-count {
    color: var(--text-muted);
    font: 500 11px/16px var(--font-mono);
  }
  .heading-grow {
    flex: 1;
  }
  .heading-aside {
    overflow: hidden;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
</style>
