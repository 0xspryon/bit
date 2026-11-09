<script lang="ts">
  /**
   * A panel `Chat` with the floating composer (A9 H2c/H2d, goal-loop slice 6a): one turn
   * whose rows a test replaces through `write`, and a composer whose box grows into a dock
   * when `setDock(true)` is called.
   */
  import type { LiveItem } from "@bit/contracts";

  import { rowsFor, type ChatGroup } from "../../../src/lib/chat";
  import Chat from "../../../src/lib/components/Chat.svelte";

  let dock = $state(false);
  export const setDock = (open: boolean): void => {
    dock = open;
  };

  let items = $state<readonly LiveItem[]>([]);
  let groups = $derived<readonly ChatGroup<string>[]>([
    {
      key: "turn:1",
      subject: "turn 1",
      prose: { _tag: "live" },
      rows: rowsFor(items, true),
    },
  ]);

  export const write = (next: readonly LiveItem[]): void => {
    items = next;
  };
</script>

{#snippet separator(group: ChatGroup<string>)}
  <span>{group.subject}</span>
{/snippet}
{#snippet footnote()}
  <span>footnote</span>
{/snippet}
{#snippet composer()}
  {#if dock}
    <section class="dock-stand-in">A question for you</section>
  {:else}
    <textarea id="box"></textarea>
  {/if}
{/snippet}

<Chat
  label="Floating"
  {groups}
  {separator}
  {footnote}
  {composer}
  floating
  composerResting={!dock}
  readonly={false}
  empty="Nothing yet."
/>
