<script lang="ts">
  /**
   * The Surface graph's filter box (SGP, design F1/F2): plain text, no suggestions. A known
   * key (`kind:`, `has:`…) is drawn muted and its value in full contrast, which a plain
   * `<input>` cannot do — so the text is drawn by a mirror behind a transparent input that
   * keeps the caret, the selection and every editing key of a real field.
   */
  import { QUERY_KEYS } from "../surfaceGraph";
  import { IconSearch } from "../icons";

  let {
    value = $bindable(""),
    input = $bindable(),
    onkeydown,
  }: {
    value?: string;
    input?: HTMLInputElement | undefined;
    onkeydown?: (event: KeyboardEvent) => void;
  } = $props();

  let mirror = $state<HTMLElement | undefined>(undefined);

  const KEY = new RegExp(`^(${QUERY_KEYS.join("|")}):`, "iu");

  /** The text in runs: spaces, and words split into a muted key and the rest. */
  let parts = $derived(
    (value.match(/\s+|\S+/gu) ?? []).map((run) => {
      const key = KEY.exec(run)?.[0];
      return key === undefined
        ? { key: "", rest: run }
        : { key, rest: run.slice(key.length) };
    }),
  );

  /** Keeps the mirror under the input's text when the input scrolls sideways. */
  const sync = (): void => {
    if (mirror !== undefined && input !== undefined)
      mirror.scrollLeft = input.scrollLeft;
  };
  $effect(() => {
    void value;
    sync();
  });
</script>

<label class="query">
  <IconSearch class="glass" width="13" height="13" aria-hidden="true" />
  <span class="field">
    <span class="mirror" aria-hidden="true" bind:this={mirror}
      >{#each parts as part, index (index)}{#if part.key !== ""}<span
            class="key">{part.key}</span
          >{/if}{part.rest}{/each}</span
    >
    {#if value === ""}
      <span class="placeholder" aria-hidden="true"
        >Filter nodes — try <span class="examples"
          >has:question kind:cookie method:POST scope:uncovered</span
        ></span
      >
    {/if}
    <input
      bind:this={input}
      bind:value
      type="text"
      aria-label="Filter nodes"
      autocomplete="off"
      spellcheck="false"
      onscroll={sync}
      onkeyup={sync}
      {onkeydown}
    />
  </span>
  <kbd aria-hidden="true">/</kbd>
</label>

<style>
  .query {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 8px;
    min-width: 0;
    height: 32px;
    padding: 0 8px 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-layer-01);
    cursor: text;
  }
  .query:focus-within {
    border-color: var(--border-focus);
  }
  .query :global(.glass) {
    flex: none;
    color: var(--icon-muted);
  }
  .field {
    position: relative;
    flex: 1;
    min-width: 0;
    height: 30px;
  }
  .mirror,
  .placeholder,
  input {
    position: absolute;
    inset: 0;
    padding: 0;
    font: 400 13px/30px var(--font-mono);
    white-space: pre;
    overflow: hidden;
  }
  .mirror {
    color: var(--text-base);
    pointer-events: none;
  }
  .key {
    color: var(--text-muted);
  }
  .placeholder {
    /* Prose: the faint grey is for zero dots only (G8 K2 §5); muted clears 4.5:1. */
    color: var(--text-muted);
    font-family: var(--font-sans);
    pointer-events: none;
    text-overflow: ellipsis;
  }
  .examples {
    color: var(--text-muted);
    font-family: var(--font-mono);
  }
  input {
    width: 100%;
    border: 0;
    outline: 0;
    background: transparent;
    color: transparent;
    caret-color: var(--text-base);
  }
  input::selection {
    background: var(--overlay-pressed);
    color: transparent;
  }
  kbd {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 4px;
    border: 1px solid var(--border-base);
    border-radius: 4px;
    color: var(--text-muted);
    font: 500 11px/1 var(--font-mono);
  }
</style>
