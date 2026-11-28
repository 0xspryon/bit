<script lang="ts">
  /**
   * A `Chat` with the floating composer: one turn whose rows a test replaces through
   * `write`, and a composer whose box gives way to a dock stand-in on `setDock(true)`, which
   * is also when the box stops resting; `setLongDraft(true)` stops it resting with no dock.
   */
  import type { LiveItem } from "@bit/contracts";

  import { rowsFor, type ChatGroup } from "../../../src/lib/chat";
  import Chat from "../../../src/lib/components/Chat.svelte";

  let {
    layout = "panel",
    docked = false,
  }: { layout?: "panel" | "thread"; docked?: boolean } = $props();

  // Read once: whether the dock is up at mount.
  // svelte-ignore state_referenced_locally
  let dock = $state(docked);
  export const setDock = (open: boolean): void => {
    dock = open;
  };
  /** A long draft in the box: not at rest, and no question docked. */
  let long = $state(false);
  export const setLongDraft = (on: boolean): void => {
    long = on;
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
    <!-- The dock's shape: a header band, its body, a footer band (with Send). -->
    <section class="question-dock" tabindex="-1">
      <header class="head">Question 1 of 3</header>
      <p>A question for you</p>
      <footer class="foot"><button type="button">Send</button></footer>
    </section>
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
  {layout}
  floating
  composerResting={!dock && !long}
  questionDocked={dock}
  readonly={false}
  empty="Nothing yet."
/>
