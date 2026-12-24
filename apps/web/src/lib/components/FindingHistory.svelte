<script lang="ts">
  /**
   * A finding's History (A14 P6, P6b): every revision, newest first — its number, when, what
   * changed, who wrote it — each opening the page as it was. The withdrawal is its own line,
   * newest, and not a revision. Past {@link HISTORY_SHOWN} lines the older ones fold.
   */
  import type { FindingDetailView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import {
    historyFold,
    revisionAuthor,
    revisionChanges,
  } from "../findingsText";
  import { IconAngleDown, IconArchive } from "../icons";
  import FindingSection from "./FindingSection.svelte";
  import PlaceLink from "./PlaceLink.svelte";
  import When from "./When.svelte";

  let { app, page }: { app: App; page: FindingDetailView } = $props();

  let whole = $state(false);
  const finding = $derived(page.finding);
  const old = $derived(page.shown.revision !== finding.revision);
  const fold = $derived(historyFold(page.history, page.shown.revision, whole));
</script>

{#snippet end()}
  {#if page.history.length > 1}
    <span class="hint">Open any revision to read it as it was</span>
  {/if}
{/snippet}

<FindingSection
  id="finding-history"
  title="History"
  part="history"
  gap={6}
  count={`${String(page.history.length)} ${page.history.length === 1 ? "revision" : "revisions"}`}
  {end}
>
  <ol>
    {#if finding.withdrawnAt !== null}
      <li class="rev-row withdrawal" data-part="withdrawal-line">
        <span class="rn"
          ><IconArchive width="12" height="12" aria-hidden="true" /></span
        >
        <span class="rwhen"><When at={finding.withdrawnAt} /></span>
        <span class="cell">
          <span class="rwhat"
            >Withdrawn: {finding.withdrawReason}
            <span class="faint"
              >· not a revision: revision {finding.revision} stays current</span
            ></span
          >
        </span>
        <span class="rby">You · the operator</span>
        <span class="ropen"></span>
      </li>
    {/if}
    {#each fold.lines as revision (revision.revision)}
      {@const changes = revisionChanges(
        revision,
        page.history.find((each) => each.revision === revision.revision - 1),
      )}
      {@const current = revision.revision === finding.revision}
      {@const here = revision.revision === page.shown.revision}
      {@const who = revisionAuthor(revision)}
      <li
        class={["rev-row", here && old && "shown"]}
        aria-current={here ? "true" : undefined}
      >
        <span class="rn">{revision.revision}</span>
        <span class="rwhen"><When at={revision.createdAt} /></span>
        <span class="cell">
          <span class="rwhat"
            >{revision.whatChanged}{#if changes.length > 0}<span class="faint"
                >{` · changed ${changes.join(", ")}`}</span
              >{/if}</span
          >
          {#if current || page.report?.sourceRevision === revision.revision}
            <span class="chips">
              {#if current}<span class="chip current" data-part="current"
                  >Current</span
                >{/if}
              {#if page.report?.sourceRevision === revision.revision}<span
                  class="chip"
                  data-part="report-source">Report written from this</span
                >{/if}
            </span>
          {/if}
        </span>
        <span class="rby" title={who}>{who}</span>
        <span class="ropen">
          {#if here}
            {#if old}<span class="faint">Shown</span>{/if}
          {:else}
            <PlaceLink
              {app}
              label="Open revision {revision.revision}"
              place={{
                kind: "finding",
                targetId: app.viewTargetId,
                findingId: finding.findingId,
                ...(current ? {} : { revision: revision.revision }),
              }}>Open</PlaceLink
            >
          {/if}
        </span>
      </li>
    {/each}
  </ol>
  {#if fold.folded > 0}
    <button type="button" class="more" onclick={() => (whole = true)}>
      <IconAngleDown width="12" height="12" aria-hidden="true" />
      Show {fold.folded} earlier {fold.folded === 1 ? "revision" : "revisions"}
    </button>
  {/if}
</FindingSection>

<style>
  .hint {
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  ol {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .rev-row {
    display: grid;
    grid-template-columns: 36px 112px minmax(0, 1fr) 220px 56px;
    gap: 12px;
    align-items: start;
    padding: 9px 8px;
    border-top: 1px solid var(--border-muted);
    overflow-wrap: anywhere;
  }
  .rev-row.shown {
    background: var(--overlay-hover);
  }
  .rn {
    color: var(--text-base);
    font: 500 12px/20px var(--font-mono);
  }
  .rn :global(svg) {
    margin-top: 4px;
    color: var(--icon-muted);
  }
  .rwhen {
    color: var(--text-faint);
    font: 400 12px/20px var(--font-mono);
  }
  .rwhat {
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
  }
  .faint {
    color: var(--text-faint);
  }
  .chips {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-left: 6px;
    vertical-align: top;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    box-sizing: border-box;
    height: 20px;
    padding: 0 8px;
    border: 1px solid var(--border-base);
    border-radius: 10px;
    background: var(--bg-layer-01);
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .chip.current {
    border-color: var(--border-strong);
    background: none;
    color: var(--text-base);
  }
  .rby {
    overflow: hidden;
    color: var(--text-muted);
    font: 400 12px/20px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ropen {
    color: var(--text-base);
    font: 400 12px/20px var(--font-sans);
    text-align: right;
  }
  .more {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    gap: 7px;
    height: 30px;
    padding: 0 12px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: none;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .more:hover {
    background: var(--overlay-hover);
  }
  .more:focus-visible {
    outline: 1px solid var(--border-focus);
    outline-offset: 2px;
  }
  /* A14 P10: two lines, the words on the second with the row's whole width. */
  @container (max-width: 860px) {
    .rev-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 12px;
      padding: 10px 8px;
    }
    .cell {
      display: contents;
    }
    .rby {
      max-width: 240px;
    }
    .chips {
      order: 1;
      margin-left: 0;
    }
    .ropen {
      order: 2;
      margin-left: auto;
    }
    .rwhat {
      flex-basis: 100%;
      order: 3;
    }
  }
</style>
