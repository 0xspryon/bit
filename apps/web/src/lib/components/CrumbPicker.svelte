<script lang="ts">
  /**
   * One crumb in the title bar, and the picker it opens.
   *
   * **The crumb is the switcher.** There is no tab row: each crumb opens a list of its
   * siblings — targets on the first, goals or sections on the second — so the operator
   * moves sideways at either level without going back up. The same control at every level
   * puts "switch" and "start a new one" in the same place.
   *
   * The trigger and the popover are one component so that a click on the trigger is not
   * read as a click outside the popover: the outside test is against this whole root. A
   * caller closes it on a choice by setting the bound `open` to false.
   *
   * Rows are the caller's, rendered inside `.options`; a row that is a `button.option`
   * gets this picker's row style, and `.option-main`, `.option-sub` and `.option-end`
   * lay out its parts. The footer is the caller's too, inside `.foot`, with `button.foot-item`.
   *
   * A crumb for a level above the page can be **split** (`way`): its name is a link back to
   * that level, and the caret beside it is a button of its own that opens the list.
   */
  import type { Snippet } from "svelte";
  import { IconAngleDown, IconSearch } from "../icons";
  import { composing } from "../composing";
  import { routedInApp } from "../placeLink";

  let {
    label,
    placeholder,
    title,
    query = $bindable(""),
    open = $bindable(false),
    width = 324,
    align = "start",
    chip = false,
    long = false,
    searchable = true,
    onenter,
    way,
    trigger,
    rows,
    footer,
  }: {
    /** What the list is, for a screen reader: "Switch target". */
    label: string;
    placeholder: string;
    /**
     * The trigger's tooltip: what the crumb names, for when its text is cut short — or, on
     * a tablet's "…", the crumbs it stands for (er, D0).
     */
    title?: string | undefined;
    query?: string;
    open?: boolean;
    width?: number;
    /**
     * Which edge of the crumb the popover lines up with. `end` for a crumb on the bar's
     * right-hand side, where a popover opening rightwards would run off the window.
     */
    align?: "start" | "end";
    /**
     * Draw the trigger as a bordered, monospaced chip rather than a quiet crumb: how A6 sets
     * the importer's session control, which is a value (`Session 18:02`) and not a place.
     */
    chip?: boolean;
    /**
     * A long name cut short by its width (A9 H1d's goal crumb): up to 440px, in the crumb's
     * regular weight, its tail an ellipsis.
     */
    long?: boolean;
    /**
     * Whether the list has a filter field. On by default; a short list that is not a
     * catalogue (A6 draws three sessions) is not worth one.
     */
    searchable?: boolean;
    /** Enter in the search field: usually, take the first match. */
    onenter?: () => void;
    /** Splits the crumb: its name goes here, and only the caret opens the list. */
    way?:
      | { readonly name: string; readonly href: string; go: () => void }
      | undefined;
    /** The crumb's face. A split crumb's is the way's name. */
    trigger?: Snippet;
    rows: Snippet;
    footer?: Snippet;
  } = $props();

  let root = $state<HTMLDivElement | undefined>(undefined);
  let button = $state<HTMLButtonElement | undefined>(undefined);
  let search = $state<HTMLInputElement | undefined>(undefined);

  function close(refocus: boolean) {
    open = false;
    query = "";
    if (refocus) button?.focus();
  }

  $effect(() => {
    if (open) search?.focus();
  });

  /**
   * Where focus goes when the picker closes by a pick: the row that held it is gone with the
   * popover, which would leave focus on `<body>`. The crumb is the one control certain to
   * still be there (it is the switcher for the page the pick opened), so it takes focus
   * unless something else on the page already has it.
   */
  let wasOpen = false;
  $effect(() => {
    if (open) {
      wasOpen = true;
      return;
    }
    if (!wasOpen) return;
    wasOpen = false;
    queueMicrotask(() => {
      const active = document.activeElement;
      if (active === null || active === document.body) button?.focus();
    });
  });

  /** The rows a keyboard walks: the caller's `button.option`s, then the footer's items. */
  const rowButtons = (): HTMLButtonElement[] =>
    root === undefined
      ? []
      : [
          ...root.querySelectorAll<HTMLButtonElement>(
            ".options button.option:not(:disabled), .foot button.foot-item:not(:disabled)",
          ),
        ];

  /**
   * ArrowDown and ArrowUp walk the rows from the search field and between rows; ArrowUp on
   * the first row returns to the search. The row with focus is the highlighted one, so Enter
   * opens that row — not always the top match, which is what Enter in the search field takes.
   */
  function walk(event: KeyboardEvent): void {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (composing(event)) return;
    const rows = rowButtons();
    if (rows.length === 0) return;
    const at = rows.findIndex((row) => row === document.activeElement);
    event.preventDefault();
    if (event.key === "ArrowDown") {
      rows[at === -1 ? 0 : Math.min(at + 1, rows.length - 1)]?.focus();
    } else if (at <= 0) {
      search?.focus();
    } else {
      rows[at - 1]?.focus();
    }
  }
</script>

<svelte:window
  onpointerdown={(event) => {
    if (!open || root === undefined) return;
    if (event.target instanceof Node && root.contains(event.target)) return;
    close(false);
  }}
  onkeydown={(event) => {
    if (open && event.key === "Escape" && !composing(event)) {
      event.preventDefault();
      close(true);
    }
  }}
/>

<div class={["crumb-picker", way !== undefined && "split"]} bind:this={root}>
  {#if way !== undefined}
    <a
      class="crumb-way"
      href={way.href}
      title={way.name}
      onclick={(event) => {
        if (!routedInApp(event)) return;
        event.preventDefault();
        close(false);
        way.go();
      }}>{way.name}</a
    >
  {/if}
  <button
    bind:this={button}
    class={[
      "crumb",
      way !== undefined && "arrow",
      open && "open",
      chip && "chip",
      long && "long",
    ]}
    title={way !== undefined ? label : title === "" ? undefined : title}
    aria-label={way !== undefined ? label : undefined}
    aria-haspopup="dialog"
    aria-expanded={open}
    onclick={() => (open ? close(false) : (open = true))}
  >
    {#if way === undefined}{@render trigger?.()}{/if}
    <IconAngleDown class="caret" width="12" height="12" />
  </button>

  {#if open}
    <!--
      Focusable by script only (`tabindex="-1"`), as a dialog that handles keys must be: the
      arrow keys that walk its rows are heard here, wherever in it focus is.
    -->
    <div
      class={["picker", align === "end" && "end"]}
      role="dialog"
      tabindex="-1"
      aria-label={label}
      style:width="{width}px"
      onkeydown={walk}
    >
      <label class={["search", !searchable && "off"]}>
        <IconSearch width="14" height="14" />
        <input
          bind:this={search}
          bind:value={query}
          {placeholder}
          aria-label={placeholder}
          onkeydown={(event) => {
            if (
              event.key === "Enter" &&
              onenter !== undefined &&
              !composing(event)
            ) {
              event.preventDefault();
              onenter();
              close(false);
            }
          }}
        />
        <kbd>Esc</kbd>
      </label>
      <div class="options">{@render rows()}</div>
      {#if footer}<div class="foot">{@render footer()}</div>{/if}
    </div>
  {/if}
</div>

<style>
  .crumb-picker {
    position: relative;
    flex: none;
    min-width: 0;
  }
  /*
   * A long name's crumb gives way when the crumbs run out of room (bug-forge C3: an attempt
   * page's Intents and intent crumbs follow it, at 1024): its own name ellipses first.
   */
  .crumb-picker:has(> .crumb.long) {
    flex: 0 10 auto;
    min-width: 80px;
    max-width: 440px;
  }
  .crumb {
    display: flex;
    align-items: center;
    gap: 7px;
    max-width: 280px;
    height: 26px;
    padding: 0 8px;
    border: 1px solid transparent;
    border-radius: 5px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .crumb:hover {
    border-color: var(--border-base);
    background: var(--overlay-hover);
  }
  .crumb.long {
    gap: 5px;
    max-width: 100%;
    padding: 0 6px 0 8px;
    font-weight: 400;
  }
  .crumb.chip {
    padding: 0 9px;
    border-color: var(--border-base);
    font: 400 12px/16px var(--font-mono);
  }
  .crumb.open {
    border-color: var(--border-strong);
    background: var(--bg-layer-02);
  }
  /* A split crumb: two buttons side by side, each with its own hover. */
  .crumb-picker.split {
    display: flex;
    align-items: center;
    gap: 1px;
  }
  .crumb-way {
    display: inline-flex;
    flex: none;
    align-items: center;
    height: 26px;
    padding: 0 6px;
    border-radius: 5px 0 0 5px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    text-decoration: none;
  }
  .crumb-way:hover {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
  .crumb.arrow {
    flex: none;
    justify-content: center;
    width: 24px;
    padding: 0;
    border-radius: 0 5px 5px 0;
  }
  .crumb :global(.caret) {
    flex: none;
    color: var(--icon-muted);
  }
  .crumb.open :global(.caret) {
    color: var(--icon-base);
  }

  .picker {
    position: absolute;
    top: calc(100% + 9px);
    left: 0;
    z-index: 20;
    display: flex;
    flex-direction: column;
    max-height: min(520px, calc(100dvh - 80px));
    padding: 6px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
    box-shadow: 0 18px 48px #00000070;
  }
  .picker.end {
    right: 0;
    left: auto;
  }
  .search {
    display: flex;
    flex: none;
    align-items: center;
    gap: 9px;
    height: 36px;
    margin-bottom: 6px;
    padding: 0 8px;
    border-bottom: 1px solid var(--border-muted);
    color: var(--icon-muted);
  }
  .search.off {
    display: none;
  }
  .search input {
    flex: 1;
    min-width: 0;
    border: 0;
    background: transparent;
    color: var(--text-base);
    font: 400 13px/18px var(--font-sans);
    outline: none;
  }
  .search input::placeholder {
    color: var(--text-faint);
  }
  kbd {
    flex: none;
    padding: 1px 5px;
    border: 1px solid var(--border-base);
    border-radius: 3px;
    color: var(--text-muted);
    font: 500 10px/14px var(--font-mono);
  }

  .options {
    display: flex;
    flex-direction: column;
    /*
     * A gap between the rows, because every row here is two lines — a name, and a fact
     * about it underneath — and with none the rows read as one block of text: the current
     * row's highlight runs straight into the next row's name, and the only thing marking
     * a boundary is the 1px between a row's own two lines, which says the opposite.
     *
     * 4px against that 1px is what makes a row's two lines bind to each other and the
     * rows come apart. It is the rail's own number for a column of selectable rows
     * (`Sidebar`'s `.groups`, at the smaller 2px a one-line row needs); there is no
     * spacing scale in `tokens.css` to take it from.
     */
    gap: 4px;
    min-height: 0;
    overflow-y: auto;
  }
  .options :global(.option) {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    /*
     * 10px down the sides of two lines, where a one-line row in the rail takes 7px of
     * one. The horizontal 8px is unchanged: it is what lines a row's text up with the
     * group label above it.
     */
    padding: 10px 8px;
    border: 0;
    border-radius: var(--radius-md);
    background: transparent;
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  .options :global(.option:hover),
  .options :global(.option[aria-current="true"]) {
    background: var(--overlay-hover);
  }
  /* The row the arrow keys are on: the one Enter opens. */
  .options :global(.option:focus-visible),
  .foot :global(.foot-item:focus-visible) {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
    background: var(--overlay-hover);
  }
  .options :global(.option-main) {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }
  .options :global(.option-name) {
    overflow: hidden;
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .options :global(.option-name.dim) {
    color: var(--text-muted);
  }
  .options :global(.option-sub) {
    overflow: hidden;
    color: var(--text-muted);
    font: 400 11px/15px var(--font-mono);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .options :global(.option-sub.warn) {
    color: var(--state-fg-warning);
  }
  .options :global(.option-sub.faint) {
    color: var(--text-faint);
  }
  .options :global(.option-end) {
    flex: none;
    color: var(--icon-base);
  }
  .options :global(.option-end.warn) {
    color: var(--state-fg-warning);
  }
  .options :global(.none) {
    margin: 0;
    padding: 8px;
    color: var(--text-faint);
    font-size: 13px;
  }

  .foot {
    display: flex;
    flex: none;
    align-items: center;
    gap: 6px;
    margin-top: 6px;
    padding: 6px 2px 2px;
    border-top: 1px solid var(--border-muted);
  }
  .foot :global(.foot-item) {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 7px 6px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text-muted);
    font: 400 13px/18px var(--font-sans);
    cursor: pointer;
  }
  .foot :global(.foot-item:first-child) {
    flex: 1;
  }
  .foot :global(.foot-item:hover) {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
</style>
