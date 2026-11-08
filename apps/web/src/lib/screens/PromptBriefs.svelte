<script lang="ts">
  /**
   * Target settings › Briefs (A10 T2b): the handoff briefs — messages the app assembles and
   * sends to a session at fixed moments — as this target has them. A row opens the brief's
   * editor (T4). There is no New: briefs are bit's, one per moment, edited but never
   * created, duplicated or deleted.
   *
   * **Only briefs whose moment exists are listed** (the operator's rule: never show an edit
   * that changes nothing) — today the planner round brief and the worker attempt brief, the
   * two the server returns. Hidden until their moment arrives:
   * - planner notes, the challenger stage brief, answer the planner's question — slice 4;
   * - the next-worker handoff, the handoff summary request — slice 5;
   * - resume after pause, the pause wind-down request — slice 6;
   * - the quota probe — slice 7.
   */
  import { builtInBrief } from "@bit/prompts";
  import { tick } from "svelte";

  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import { dayLabel, editorName, promptStateLabel } from "../promptEditor";
  import { itemKeyOf } from "../prompts.svelte";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let prompts = $derived(app.prompts);
  let view = $derived(
    prompts.indexTargetId === app.viewTargetId ? prompts.index : undefined,
  );
  let rows = $derived(
    (view?.briefs ?? []).flatMap((row) => {
      const spec = builtInBrief(row.id);
      return spec === undefined ? [] : [{ row, spec }];
    }),
  );
  let targetName = $derived(app.selected?.name ?? app.viewTargetId);
  /**
   * A row action (Reset to built-in, Use bit's new text), then focus back on that row's
   * name: the button it was pressed on goes away with the state it offered, and focus
   * would otherwise fall to the page body (slice 3 review 2, L-c).
   */
  const resetRow = async (
    id: string,
    version: number,
    parts?: Parameters<typeof prompts.resetFromIndex>[4],
  ): Promise<void> => {
    await prompts.resetFromIndex(app.viewTargetId, "brief", id, version, parts);
    await tick();
    document
      .querySelector<HTMLElement>(`li[data-brief="${CSS.escape(id)}"] .name a`)
      ?.focus();
  };
</script>

<div class="page">
  <header class="head">
    <div class="titles">
      <h1>Briefs</h1>
      <p>
        The messages bit assembles and sends to a session at fixed moments. bit
        builds every brief from the text as last saved, so an edit applies from
        the next brief it sends — in running goals too.
      </p>
      <p class="scope">
        These apply to <span class="mono">{targetName}</span> only.
      </p>
    </div>
  </header>

  <div class="body">
    {#if view === undefined}
      {#if prompts.indexState === "failed"}
        <Banner tone="danger">{prompts.indexDetail}</Banner>
        <div>
          <Button onclick={() => void prompts.loadIndex(app.viewTargetId)}>
            Try again
          </Button>
        </div>
      {:else}
        <p class="quiet" role="status">Reading this target's briefs…</p>
      {/if}
    {:else}
      {#if prompts.indexActionDetail !== ""}
        <Banner tone="danger">{prompts.indexActionDetail}</Banner>
      {/if}
      <section class="table" aria-label="Handoff briefs">
        <div class="caption">
          <span class="caption-title">Handoff briefs</span>
          <span class="caption-note"
            >Sent by the app at fixed moments · edit the wording, not when they
            are sent</span
          >
        </div>
        <div class="row header" role="presentation">
          <span>Brief</span>
          <span>From → To</span>
          <span>State</span>
          <span>Edited</span>
        </div>
        <ul>
          {#each rows as { row, spec } (row.id)}
            <li class="row" data-brief={row.id}>
              <span class="name">
                <a
                  class="title"
                  href={app.targetSettingsHref("briefs", row.id)}
                  onclick={(event) => {
                    event.preventDefault();
                    app.openTargetSettings("briefs", row.id);
                  }}>{spec.name}</a
                >
                <span class="when"
                  ><span class="when-label">Sent when:</span>
                  {spec.sentWhen}</span
                >
              </span>
              <span class="route">{spec.fromTo}</span>
              <span class={["state", row.state]}>
                <span class={["state-chip", row.state]}
                  >{promptStateLabel(row.state)}</span
                >
                {#if row.state === "changed" || row.state === "unreadable"}
                  <span class="state-actions">
                    <Button
                      size="sm"
                      variant="outline"
                      loading={prompts.indexBusy === itemKeyOf("brief", row.id)}
                      disabled={prompts.indexBusy !== ""}
                      onclick={() => void resetRow(row.id, row.version)}
                      >{row.state === "unreadable"
                        ? "Reset to built-in"
                        : "Use bit's new text"}</Button
                    >
                  </span>
                {/if}
              </span>
              <span class="edited mono"
                >{row.editedAt === null
                  ? "—"
                  : `${dayLabel(row.editedAt)} · ${editorName(row.editedBy)}`}</span
              >
            </li>
          {/each}
        </ul>
      </section>
    {/if}
  </div>
</div>

<style>
  .page {
    --edge: 32px;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .head {
    padding: 28px var(--edge) 20px;
    border-bottom: 1px solid var(--border-muted);
  }
  .titles {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-width: 900px;
  }
  h1 {
    margin: 0;
    color: var(--text-base);
    font: 600 22px/28px var(--font-sans);
    letter-spacing: -0.01em;
  }
  .titles p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .titles .scope {
    color: var(--text-faint);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .body {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 16px;
    min-height: 0;
    padding: 20px var(--edge) 24px;
    overflow: auto;
  }
  .quiet {
    margin: 0;
    color: var(--text-faint);
    font-size: 13px;
  }
  .table {
    border: 1px solid var(--border-muted);
    border-radius: 10px;
  }
  .caption {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 12px;
    align-items: baseline;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border-muted);
  }
  .caption-title {
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
  }
  .caption-note {
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .row {
    display: grid;
    grid-template-columns: minmax(260px, 2.6fr) 1.2fr 1.4fr 0.8fr;
    gap: 16px;
    align-items: start;
    padding: 12px 16px;
    border-top: 1px solid var(--border-muted);
    color: var(--text-muted);
    font: 400 13px/18px var(--font-sans);
  }
  .row.header {
    border-top: none;
    color: var(--text-faint);
    font: 500 11px/16px var(--font-sans);
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .name {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .title {
    color: var(--text-base);
    font-weight: 500;
    text-decoration: none;
  }
  .title:hover {
    text-decoration: underline;
  }
  .title:focus-visible {
    border-radius: 3px;
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
  }
  .when {
    color: var(--text-faint);
    font-size: 12px;
  }
  .when-label {
    color: var(--text-muted);
  }
  .state {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .state-chip {
    align-self: flex-start;
    padding: 1px 8px;
    border: 1px solid var(--border-muted);
    border-radius: 999px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .state-chip.edited {
    color: var(--text-base);
  }
  .state-chip.changed {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
    font-weight: 500;
  }
  .state-chip.unreadable {
    border-color: var(--state-border-danger);
    background: var(--state-bg-danger);
    color: var(--state-fg-danger);
    font-weight: 500;
  }
  .edited {
    font-size: 12px;
    white-space: nowrap;
  }
</style>
