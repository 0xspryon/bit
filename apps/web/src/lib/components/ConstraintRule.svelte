<script lang="ts">
  /** The rule a pause rests on, in its words: a link to it, plain once it was deleted. */
  import type { GoalPauseView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { constraintRef } from "../refText";
  import PlaceLink from "./PlaceLink.svelte";

  let {
    app,
    constraint,
  }: { app: App; constraint: NonNullable<GoalPauseView["constraint"]> } =
    $props();

  let found = $derived(constraintRef(app, constraint.constraintId));
</script>

{#if found === undefined}“{constraint.rule}”{:else}<PlaceLink
    {app}
    place={found.place}>“{constraint.rule}”</PlaceLink
  >{/if}
