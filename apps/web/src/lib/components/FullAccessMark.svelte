<script lang="ts">
  /**
   * The one "full access" mark (goal port P8): a session or a pill whose agent runs any tool
   * without asking. One mark and one word wherever it is drawn — the Agent sessions list, a
   * goal's session picker, a model pill and a harness row — for a Claude Code role that runs
   * `bypassPermissions` (slice 6b) and for every role on Pi, which has no permission gate
   * (D5). Whether it is drawn is `@bit/prompts`' `runsWithFullAccess`, from the one map.
   *
   * **What it means, per harness** (slice 6c §7, goal port D1): `driver` picks the sentence
   * (`fullAccessExplanation`). With `explain` the mark is a button that opens that sentence
   * below it — reachable by keyboard and touch, not only by hovering a `title` — and Escape or
   * a second press closes it. Without it (the mark sits inside another control, such as a
   * picker row) it stays a passive word whose title says the same; the surrounding control
   * says it in full elsewhere.
   *
   * **On a triager** (F4 review 1, M1) the sentence is the check's own: with `role` set to
   * `triager` the mark says a check there is not confined to reading, which is what "full
   * access" means for an agent that is supposed only to read.
   *
   * Small, in warning colours, never hidden. `shrink` lets it ellipse to "full…" inside a
   * squeezed chip (goal port P1 review, M1) while keeping its box.
   */
  import type { PromptRole } from "@bit/contracts";
  import { FULL_ACCESS_TITLE, fullAccessExplanation } from "@bit/prompts";

  let {
    shrink = false,
    driver = undefined,
    explain = false,
    role = undefined,
  }: {
    shrink?: boolean;
    /** The session's or pill's harness driver (`claude-code`, `pi`), when known. */
    driver?: string | undefined;
    /** A button that discloses the sentence, where the mark is not inside a control. */
    explain?: boolean;
    /** The agent's role, where the mark's sentence depends on it (a triager's does). */
    role?: PromptRole | undefined;
  } = $props();

  let open = $state(false);
  const id = $props.id();
  let text = $derived(
    driver === undefined
      ? FULL_ACCESS_TITLE
      : fullAccessExplanation(driver, role),
  );
</script>

{#if explain}
  <span class="explained">
    <button
      type="button"
      class={["full-access", "as-button", shrink && "shrink"]}
      aria-expanded={open}
      aria-controls="full-access-{id}"
      title={text}
      onclick={(event) => {
        // Inside a row that opens on click, the mark only opens its sentence.
        event.preventDefault();
        event.stopPropagation();
        open = !open;
      }}
      onkeydown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          open = false;
        }
      }}
      onblur={() => (open = false)}>full access</button
    >
    {#if open}
      <span class="note" role="note" id="full-access-{id}">{text}</span>
    {/if}
  </span>
{:else}
  <span class={["full-access", shrink && "shrink"]} title={text}
    >full access</span
  >
{/if}

<style>
  .full-access {
    flex: none;
    padding: 0 5px;
    box-sizing: border-box;
    border: 1px solid var(--state-border-warning);
    border-radius: var(--radius-sm);
    background: var(--state-bg-warning);
    color: var(--text-base);
    font: 500 10px/16px var(--font-sans);
    white-space: nowrap;
  }
  .full-access.shrink {
    flex: 0 1 auto;
    min-width: 4.5em;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .explained {
    position: relative;
    display: inline-flex;
    flex: none;
  }
  .as-button {
    margin: 0;
    cursor: pointer;
  }
  .as-button:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  /* Below the mark, over what follows, inside the page's width at 1024. */
  .note {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 20;
    width: max-content;
    max-width: 260px;
    padding: 6px 8px;
    border: 1px solid var(--state-border-warning);
    border-radius: var(--radius-sm);
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
    white-space: normal;
    box-shadow: 0 4px 12px rgb(0 0 0 / 0.15);
  }
</style>
