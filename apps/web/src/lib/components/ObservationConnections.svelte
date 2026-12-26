<script lang="ts">
  /**
   * What one observation connects (round contexts3, A24 R11 and R12): one sentence for each
   * thing it recorded as reached, or only suggested, through an endpoint or a service. Its
   * own page and the Observations panel say the same one. The way in opens that endpoint on
   * the Surface graph, "Open in graph" the thing itself.
   */
  import type { TargetObservationDetail } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { nodePlace, reachedPlace } from "../observationsText";
  import { CONNECTION_VERBS, wayInText } from "../surfaceReached";
  import PlaceLink from "./PlaceLink.svelte";
  import ReachedArrow from "./ReachedArrow.svelte";

  let { app, record }: { app: App; record: TargetObservationDetail } = $props();
</script>

<ul>
  {#each record.connections as each, index (index)}
    <li data-connection={each.contextId}>
      <span class="turn"><ReachedArrow /></span>
      <span class="line">
        <span class={["said", each.withdrawnReason !== null && "taken-back"]}
          >{CONNECTION_VERBS[each.shows]} <b>{each.name}</b> through
          {#if "path" in each.through}<PlaceLink
              {app}
              cls="path"
              title={each.through.path}
              place={nodePlace(
                app.viewTargetId,
                record.row.goalId,
                each.through.path,
              )}>{wayInText(each.through.path)}</PlaceLink
            >{:else}<b>{each.through.name}</b
            >{/if}{#if each.shows === "impact"}{" "}· showed impact{/if}{#if each.resource !== null}{" "}·
            <code>{each.resource}</code>{/if}</span
        >
        {#if each.withdrawnReason !== null}
          <span class="reason"
            ><b>Withdrawn</b> · by you: “{each.withdrawnReason}”</span
          >
        {/if}
      </span>
      <span class="open"
        ><PlaceLink
          {app}
          label={`Open ${each.name} in graph`}
          place={reachedPlace(
            app.viewTargetId,
            record.row.goalId,
            each.contextId,
          )}>Open in graph</PlaceLink
        ></span
      >
    </li>
  {/each}
</ul>

<style>
  ul {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .turn {
    flex: none;
    margin-top: 1px;
  }
  .line {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  b {
    color: var(--text-base);
    font-weight: 600;
  }
  .line :global(.path),
  code {
    color: var(--text-base);
    font: 400 12px/18px var(--font-mono);
  }
  .taken-back {
    text-decoration: line-through;
  }
  .reason {
    display: block;
  }
  .open {
    flex: none;
    color: var(--text-base);
    font-size: 12px;
  }
</style>
