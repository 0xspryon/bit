<script lang="ts">
  /**
   * A link to one of the app's own places, in the running text of a page: a real address to
   * copy or open in a tab, and an ordinary click routed in the app (`placeLink.ts`). Drawn as
   * the Finding page draws its links (A14): underlined quietly, in the colour of its text.
   */
  import type { Snippet } from "svelte";
  import type { ClassValue } from "svelte/elements";

  import type { App } from "../app.svelte";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";

  let {
    app,
    place,
    cls,
    title,
    label,
    onfollow,
    children,
  }: {
    app: App;
    place: Place;
    cls?: ClassValue;
    title?: string | undefined;
    /** The accessible name, when the words alone repeat down a list ("Open"). */
    label?: string | undefined;
    /** What an ordinary click does instead of going to `place`. */
    onfollow?: (() => void) | undefined;
    children: Snippet;
  } = $props();
</script>

<a
  class={cls}
  href={pathOf(place)}
  {title}
  aria-label={label}
  onclick={(event) => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    if (onfollow === undefined) void applyPlace(app, place);
    else onfollow();
  }}>{@render children()}</a
>

<style>
  a {
    color: inherit;
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
  }
  a:hover {
    text-decoration-color: currentColor;
  }
</style>
