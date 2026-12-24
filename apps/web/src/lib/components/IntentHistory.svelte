<script lang="ts">
  /**
   * An intent's history: who did what, and when. A walking timeline in the unfolded row; on
   * the intent's own page (`page`, A20) ruled lines in the side column, newest first.
   */
  import type { IntentView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { historyText } from "../goalFormat";
  import { historyWho } from "../intentText";
  import When from "./When.svelte";

  let {
    app,
    intent,
    page = false,
  }: { app: App; intent: IntentView; page?: boolean } = $props();
</script>

{#if page}
  <ol class="lines">
    {#each [...intent.history].reverse() as line, index (intent.history.length - index)}
      <li>
        <div class="first">
          <span class="hwho">{historyWho(line.who)}</span>
          <span class="at"><When at={line.at} /></span>
        </div>
        <p>{historyText(line, app.harnesses)}</p>
      </li>
    {/each}
  </ol>
{:else}
  <ol class="history">
    {#each intent.history as line, index (index)}
      <li>
        <span
          class={["bullet", line.who === "planner" && "filled"]}
          aria-hidden="true"
        ></span>
        <span class="hwho">{historyWho(line.who)}</span>
        <span class="what"
          >{historyText(line, app.harnesses)}
          <span class="faint"><When at={line.at} /></span></span
        >
      </li>
    {/each}
  </ol>
{/if}

<style>
  ol {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .faint {
    color: var(--text-faint);
  }
  /* History: a walking timeline, the planner's steps filled. */
  .history li {
    display: flex;
    gap: 12px;
    padding: 3px 0;
    font: 400 12px/18px var(--font-sans);
  }
  .bullet {
    flex: none;
    box-sizing: border-box;
    width: 8px;
    height: 8px;
    margin-top: 5px;
    border: 1.5px solid var(--border-strong);
    border-radius: 50%;
  }
  .bullet.filled {
    border: 0;
    background: var(--text-base);
  }
  .hwho {
    flex: none;
    width: 210px;
    color: var(--text-base);
  }
  .what {
    flex: 1;
    /* A line that names a report or an attempt holds an id with no place to break. */
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--text-muted);
    text-wrap: pretty;
  }
  .lines li {
    padding: 7px 0;
    border-top: 1px solid var(--border-muted);
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .first {
    display: flex;
    justify-content: space-between;
    gap: 12px;
  }
  .lines .hwho {
    width: auto;
    font-weight: 500;
  }
  .at {
    flex: none;
    color: var(--text-faint);
  }
  .lines p {
    margin: 0;
    overflow-wrap: anywhere;
    text-wrap: pretty;
  }
</style>
