<script lang="ts">
  /**
   * "Open as page" (A17, A19, A20): the quiet icon link from a record's compact view to the
   * page of its own. A real link, so a middle click or a copied address works; an ordinary
   * click goes there in the app.
   */
  import type { App } from "../app.svelte";
  import { IconOpenPage } from "../icons";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";

  let { app, place }: { app: App; place: Place } = $props();
</script>

<a
  href={pathOf(place)}
  aria-label="Open as page"
  title="Open as page"
  onclick={(event) => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    void applyPlace(app, place);
  }}><IconOpenPage width="14" height="14" aria-hidden="true" /></a
>

<style>
  a {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border-radius: var(--radius-md);
    color: var(--icon-muted);
  }
  a:hover {
    background: var(--overlay-hover);
    color: var(--icon-base);
  }
  a:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
</style>
