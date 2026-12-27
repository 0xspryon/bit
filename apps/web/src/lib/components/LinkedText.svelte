<script lang="ts">
  /** An agent's text with the ids in it as short links ({@link textRefs}). */
  import type { IntentView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { textRefs } from "../refText";
  import PlaceLink from "./PlaceLink.svelte";

  let {
    app,
    text,
    goalId,
    intents,
  }: {
    app: App;
    text: string;
    goalId: string;
    /** The goal's intents, where the app has not opened the goal. */
    intents?: readonly IntentView[] | undefined;
  } = $props();
</script>

{#each textRefs(app, text, goalId, intents) as part, index (index)}{#if part.place === undefined}{part.text}{:else}<PlaceLink
      {app}
      place={part.place}
      title={part.title}>{part.text}</PlaceLink
    >{/if}{/each}
