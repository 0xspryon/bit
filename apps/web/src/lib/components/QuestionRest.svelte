<script lang="ts">
  /**
   * The rest of a question after what it asks, to read (round intentgroups): paragraphs at a
   * reading width, and the steps it numbers as a list.
   */
  import { questionBlocks } from "../questionText";

  let { rest }: { rest: string } = $props();
</script>

<div class="rest" data-question-rest>
  {#each questionBlocks(rest) as block, index (index)}
    {#if block.kind === "text"}
      <p>{block.text}</p>
    {:else}
      <ol>
        {#each block.steps as step, at (at)}<li>{step}</li>{/each}
      </ol>
    {/if}
  {/each}
</div>

<style>
  .rest {
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-width: 540px;
    color: var(--text-muted);
    font: 400 14px/22px var(--font-sans);
    overflow-wrap: anywhere;
    text-wrap: pretty;
  }
  p,
  ol {
    margin: 0;
  }
  ol {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-left: 22px;
  }
</style>
