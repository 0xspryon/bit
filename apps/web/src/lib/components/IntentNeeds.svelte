<script lang="ts">
  /**
   * What an intent waits on the operator for, and since when (round intentgroups): "waiting
   * for approval · 1 h", "triager failed · 48 min", one line a thing, longest wait first. The
   * clock is this component's own: a minute passing redraws these words, not the table.
   */
  import type { IntentView } from "@bit/contracts";

  import { ageText } from "../goalFormat";
  import { needsWords } from "../intentGroups";
  import { ticking } from "../ticking.svelte";

  let {
    intent,
    led = false,
  }: {
    intent: IntentView;
    /** The first thing's label stands in place of the status above, so it is not repeated. */
    led?: boolean;
  } = $props();

  const clock = ticking(() => true, 30_000);
</script>

{#each needsWords(intent) as need, index (need.kind + need.subjectId)}
  <span
    class={["need", { quiet: need.words === "waiting for approval" }]}
    data-needs-you={need.kind}
    >{need.label === undefined || (led && index === 0)
      ? ""
      : `${need.label.toLowerCase()} · `}{need.words} · {ageText(
      need.since,
      clock.now,
    )}</span
  >
{/each}

<style>
  .need {
    display: block;
    margin-top: 2px;
    color: var(--state-fg-warning);
    font: 400 11px/15px var(--font-sans);
    overflow-wrap: anywhere;
  }
  /* A proposal's own mark and its buttons say it is the operator's. */
  .need.quiet {
    color: var(--text-faint);
  }
  /* On the intent's own page (A20) the words follow the status in one line. */
  :global(.page) > .need {
    display: inline;
    margin: 0;
    font: 400 12px/18px var(--font-sans);
  }
  :global(.page) > .need::before {
    content: "· ";
    color: var(--text-faint);
  }
</style>
