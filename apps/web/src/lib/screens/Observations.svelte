<script lang="ts">
  /**
   * The Observations page (A17, round obev): every observation on the target, newest first
   * across all goals, with the three filters and Triage pending, run on the server, a pager,
   * and the one record open in the panel. Read-only, apart from the triage card's three
   * buttons in the panel.
   *
   * Each row holds only what the record holds: its number, outcome, tested claim, result
   * line, goal and when. A positive's triage sits under its pill in bit's words; a dismissed
   * positive's pill is muted and says so, so it never reads as a plain green positive.
   */
  import {
    INCONCLUSIVE_REASON_LABELS,
    INCONCLUSIVE_REASON_MEANINGS,
    OBSERVATION_PAGE_SIZES,
    type TargetObservationRow,
  } from "@bit/contracts";

  import MenuButton from "../components/MenuButton.svelte";
  import ObservationPanel from "../components/ObservationPanel.svelte";
  import Pager from "../components/Pager.svelte";
  import { IconAngleDown, IconSearch } from "../icons";
  import { relative, type App } from "../app.svelte";
  import {
    OUTCOME_OPTIONS,
    contestedLine,
    noObservationMatch,
    observationCount,
    triageLine,
  } from "../observationsText";
  import { applyPlace, pathOf, placeOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";

  let { app }: { app: App } = $props();

  const page = $derived(app.observations);
  const view = $derived(page.view);
  const rows = $derived(view?.observations ?? []);
  /** Read once per answer, so "14m" does not tick under the reader. */
  let now = $derived.by(() => {
    void view;
    return Date.now();
  });

  let searchInput = $state<HTMLInputElement | undefined>(undefined);
  /** What the search box holds; the read follows a pause in typing. */
  let typed = $state("");
  let typing: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    // A link or Clear filters moved the search: the box follows.
    const q = page.q;
    if (q !== typed.trim() && searchInput !== document.activeElement) typed = q;
  });
  $effect(() => () => clearTimeout(typing));

  const onType = (value: string): void => {
    typed = value;
    clearTimeout(typing);
    typing = setTimeout(() => {
      if (value.trim() !== page.q.trim()) page.setFilters({ q: value.trim() });
    }, 250);
  };

  const goalTitle = (goalId: string): string | undefined =>
    view?.goals.find((goal) => goal.goalId === goalId)?.title;

  const rowPlace = (row: TargetObservationRow): Place => ({
    ...(placeOf(app) as Extract<Place, { kind: "observations" }>),
    open: row.observationId,
  });

  const openRow = (row: TargetObservationRow, event: MouseEvent): void => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    if (page.openId === row.observationId) return;
    void page.open(row.observationId);
  };

  const follow = (place: Place, event: MouseEvent): void => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    void applyPlace(app, place);
  };

  function onWindowKey(event: KeyboardEvent): void {
    if (event.defaultPrevented) return;
    const target = event.target;
    const inField =
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable);
    if (event.key === "/" && !inField) {
      event.preventDefault();
      searchInput?.focus();
      return;
    }
    if (event.key !== "Escape") return;
    // A dialog or a menu above the page owns its own Esc.
    if (document.querySelector("dialog[open], [role='dialog'], [role='menu']"))
      return;
    if (page.openId !== "") {
      event.preventDefault();
      const id = page.openId;
      page.close();
      document
        .querySelector<HTMLElement>(`[data-observation="${CSS.escape(id)}"]`)
        ?.focus();
      return;
    }
    if (noMatch) {
      event.preventDefault();
      typed = "";
      page.clearFilters();
    }
  }

  /** A press on empty space closes the panel, as on the Surface graph (O2). */
  function onPagePress(event: MouseEvent): void {
    if (page.openId === "") return;
    if (!(event.target instanceof Element)) return;
    if (
      event.target.closest(
        ".row, .panel, button, input, a, label, [role='menu']",
      ) !== null
    )
      return;
    page.close();
  }

  let empty = $derived(view !== undefined && view.all === 0);
  let noMatch = $derived(
    view !== undefined && view.all > 0 && view.total === 0,
  );
  let goalLabel = $derived(
    page.goal === "" ? "All goals" : (goalTitle(page.goal) ?? page.goal),
  );
</script>

<svelte:window onkeydown={onWindowKey} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="page" onclick={onPagePress}>
  <header class="head">
    <h1>Observations</h1>
    <p class="lead">
      What workers recorded when they tested a claim, newest first, across every
      goal on this target.
    </p>
  </header>

  <div class="filters">
    <label class="search" role="search">
      <IconSearch
        width="13"
        height="13"
        aria-hidden="true"
        class="search-icon"
      />
      <input
        bind:this={searchInput}
        value={typed}
        oninput={(event) => onType(event.currentTarget.value)}
        placeholder="Search claims and results"
        aria-label="Search claims and results"
      />
      <kbd aria-hidden="true">/</kbd>
    </label>
    <div class="segmented" role="radiogroup" aria-label="Outcome">
      {#each OUTCOME_OPTIONS as option (option.id)}
        <button
          type="button"
          role="radio"
          aria-checked={page.outcome === option.id}
          class={["segment", page.outcome === option.id && "on"]}
          data-outcome={option.id === "" ? "all" : option.id}
          onclick={() => page.setFilters({ outcome: option.id })}
          >{option.label}</button
        >
      {/each}
    </div>
    <MenuButton
      label="Goal"
      triggerClass="goal-trigger"
      width={280}
      items={[
        {
          id: "",
          label: "All goals",
          current: page.goal === "",
          separator: true,
        },
        ...(view?.goals ?? []).map((goal) => ({
          id: goal.goalId,
          label: goal.title,
          current: goal.goalId === page.goal,
        })),
      ]}
      onpick={(id) => page.setFilters({ goal: id })}
    >
      {#snippet trigger()}
        <span class="trigger-label">Goal</span>
        <span class="trigger-goal">{goalLabel}</span>
        <IconAngleDown width="12" height="12" aria-hidden="true" />
      {/snippet}
    </MenuButton>
    <span class="spacer"></span>
    {#if view !== undefined}
      <span class="count mono" data-count
        >{observationCount(view.total, view.all, page.filtered)}</span
      >
    {/if}
  </div>

  <div class="body">
    {#if page.readState === "failed" && view === undefined}
      <p class="notice" role="alert">{page.detail}</p>
    {:else if view === undefined}
      <p class="quiet">Reading observations…</p>
    {:else if empty}
      <div class="empty" data-empty>
        <h2>No observations yet</h2>
        <p>
          Workers record one each time they test a claim. They show here, newest
          first.
        </p>
      </div>
    {:else}
      {#if page.readState === "failed"}
        <p class="notice" role="alert">{page.detail}</p>
      {/if}
      <div class="grid" role="grid" aria-label="Observations">
        <div class="row head-row" role="row">
          <div role="columnheader">#</div>
          <div role="columnheader">Outcome</div>
          <div role="columnheader">Tested claim · result</div>
          <div role="columnheader">Goal</div>
          <div role="columnheader" class="when">When</div>
        </div>
        {#if noMatch}
          <div class="no-match" data-no-match>
            <h2>No observation matches</h2>
            <p>
              {noObservationMatch(
                page.q,
                page.outcome,
                page.goal === "" ? undefined : goalLabel,
              )}
            </p>
            <button
              type="button"
              class="clear"
              onclick={() => {
                typed = "";
                page.clearFilters();
              }}>Clear filters <kbd>Esc</kbd></button
            >
          </div>
        {:else}
          {#each rows as row (row.observationId)}
            {@const triage = row.triage}
            {@const dismissed = triage?.status === "dismissed"}
            <a
              class={["row", page.openId === row.observationId && "selected"]}
              role="row"
              href={pathOf(rowPlace(row))}
              aria-label="Observation {row.sequence}"
              aria-selected={page.openId === row.observationId}
              data-observation={row.observationId}
              onclick={(event) => openRow(row, event)}
            >
              <div role="gridcell" class="seq mono">#{row.sequence}</div>
              <div role="gridcell" class="outcome">
                <span class="line-one">
                  <span
                    class={["pill", row.outcome, dismissed && "dismissed"]}
                    data-pill={dismissed ? "dismissed" : row.outcome}
                    ><span class="glyph" aria-hidden="true"
                      >{row.outcome === "positive"
                        ? "+"
                        : row.outcome === "negative"
                          ? "−"
                          : "?"}</span
                    >{row.outcome}</span
                  >
                  <span class="when-narrow mono"
                    >{relative(row.recordedAt, now)}</span
                  >
                </span>
                {#if row.outcome === "inconclusive" && row.inconclusiveReason !== undefined}
                  <span
                    class="reason"
                    title={INCONCLUSIVE_REASON_MEANINGS[row.inconclusiveReason]}
                    >{INCONCLUSIVE_REASON_LABELS[row.inconclusiveReason]}</span
                  >
                {/if}
                {#if triage !== undefined}
                  <span
                    class={["triage", triage.status]}
                    data-triage={triage.status}
                    title={triage.status === "dismissed" &&
                    triage.reason !== null
                      ? triage.reason
                      : undefined}
                  >
                    {#if triage.status === "pending"}<span
                        class="glyph"
                        aria-hidden="true">!</span
                      >{/if}<span class="words">{triageLine(triage)}</span></span
                  >
                  {#if triage.contested !== undefined}
                    <span class="triage contested" data-contested
                      ><span class="glyph" aria-hidden="true">!</span
                      ><span class="words"
                        >{contestedLine(triage.contested)}</span
                      ></span
                    >
                  {/if}
                {/if}
              </div>
              <div role="gridcell" class="claim-cell">
                <span class="claim" title={row.testedClaim}
                  >{row.testedClaim}</span
                >
                {#if row.resultLine === null}
                  <span class="result none">No result line</span>
                {:else}
                  <span class="result" title={row.resultLine}
                    >{row.resultLine}</span
                  >
                {/if}
              </div>
              <div role="gridcell" class="goal">{row.goalTitle ?? ""}</div>
              <div role="gridcell" class="when mono">
                {relative(row.recordedAt, now)}
              </div>
            </a>
          {/each}
        {/if}
      </div>
      {#if !noMatch}
        <Pager
          page={view.page}
          pageSize={view.pageSize}
          total={view.total}
          shown={rows.length}
          sizes={OBSERVATION_PAGE_SIZES}
          onpage={(next) => page.setPage(next)}
          onsize={(size) => page.setFilters({ pageSize: size })}
        />
      {/if}
    {/if}
  </div>

  {#if page.openId !== ""}
    <ObservationPanel {app} {now} {follow} />
  {/if}
</div>

<style>
  .page {
    position: relative;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .head {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 6px;
    max-width: 720px;
    padding: 28px 40px 14px;
  }
  h1 {
    margin: 0;
    color: var(--text-base);
    font: 530 26px/32px var(--font-sans);
    letter-spacing: -0.01em;
  }
  .lead {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .filters {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    padding: 0 40px 14px;
  }
  .search {
    position: relative;
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    width: 300px;
    height: 30px;
    padding: 0 4px 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-layer-01);
  }
  .search :global(.search-icon) {
    flex: none;
    color: var(--icon-muted);
  }
  .search input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
  }
  .search input::placeholder {
    color: var(--text-faint);
  }
  .search:focus-within {
    border-color: var(--border-focus);
  }
  kbd {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    min-width: 16px;
    height: 18px;
    padding: 0 4px;
    border: 1px solid var(--border-strong);
    border-radius: 4px;
    background: var(--bg-layer-01);
    color: var(--text-muted);
    font: 500 10px/16px var(--font-mono);
  }
  .segmented {
    display: flex;
    flex: none;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border: 1px solid var(--border-base);
    border-radius: 7px;
    background: var(--bg-layer-01);
  }
  .segment {
    height: 24px;
    padding: 0 9px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
    white-space: nowrap;
    cursor: pointer;
  }
  .segment:hover {
    color: var(--text-base);
  }
  .segment.on {
    background: var(--bg-layer-02);
    box-shadow: inset 0 0 0 1px var(--border-strong);
    color: var(--text-base);
  }
  .filters :global(.goal-trigger) {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    box-sizing: border-box;
    max-width: 320px;
    height: 30px;
    padding: 0 9px 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    white-space: nowrap;
    cursor: pointer;
  }
  .filters :global(.goal-trigger:hover) {
    background: var(--overlay-hover);
  }
  .trigger-label {
    color: var(--text-muted);
    font-weight: 400;
  }
  .trigger-goal {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .spacer {
    flex: 1;
  }
  .count {
    flex: none;
    color: var(--text-muted);
    font-size: 12px;
    line-height: 16px;
    white-space: nowrap;
  }
  .body {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    padding: 0 40px 20px;
  }
  .grid {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    /* The rows fold on the list's own width, not the window's: at 1024 px with the rail
       open the list is about 700 px, narrower than at 768 px with it closed. */
    container: rows / inline-size;
  }
  .row {
    display: grid;
    grid-template-columns: 64px 216px minmax(0, 1fr) 176px 56px;
    align-items: start;
    min-height: 58px;
    border-bottom: 1px solid var(--border-muted);
    color: inherit;
    text-decoration: none;
  }
  a.row:hover {
    background: var(--overlay-hover);
  }
  a.row.selected {
    background: var(--bg-layer-02);
  }
  a.row:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .head-row {
    align-items: center;
    min-height: 32px;
    height: 32px;
    border-bottom-color: var(--border-base);
  }
  .head-row > div {
    padding: 0 12px;
    color: var(--text-faint);
    font: 500 11px/16px var(--font-sans);
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .head-row > .when {
    text-align: right;
  }
  .seq {
    padding: 11px 12px;
    color: var(--text-muted);
    font: 500 12px/20px var(--font-mono);
  }
  .outcome {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    min-width: 0;
    padding: 10px 12px;
  }
  .line-one {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .when-narrow {
    display: none;
    color: var(--text-faint);
    font-size: 12px;
  }
  .pill {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 4px;
    box-sizing: border-box;
    height: 20px;
    padding: 0 7px;
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .glyph {
    font: 600 11px/1 var(--font-mono);
  }
  .pill.positive {
    border-color: var(--state-border-success);
    color: var(--state-fg-success);
  }
  .pill.negative {
    border-color: var(--state-border-info);
    color: var(--state-fg-info);
  }
  /* A dismissed positive never reads as a green positive (review 2). */
  .pill.positive.dismissed {
    border-color: var(--border-strong);
    color: var(--text-faint);
    text-decoration: line-through;
  }
  .reason {
    color: var(--text-muted);
    font: 400 11px/16px var(--font-sans);
  }
  .triage {
    display: inline-flex;
    align-items: baseline;
    gap: 5px;
    max-width: 100%;
    overflow: hidden;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* The words, not the flex box, carry the ellipsis: a flex container's bare text is
     never cut with one. */
  .triage .words {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .triage.pending,
  .triage.contested {
    color: var(--state-fg-warning);
  }
  .triage.dismissed {
    color: var(--text-faint);
    font-weight: 400;
  }
  .claim-cell {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    padding: 10px 12px;
  }
  .claim,
  .result {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .claim {
    color: var(--text-base);
    font: 500 13px/20px var(--font-sans);
  }
  .result {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .result.none {
    color: var(--text-faint);
    font-style: italic;
  }
  .goal {
    overflow: hidden;
    padding: 12px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row > .when {
    padding: 12px;
    color: var(--text-faint);
    font-size: 12px;
    line-height: 18px;
    text-align: right;
  }
  .empty,
  .no-match {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    padding: 48px 12px;
  }
  .empty {
    align-items: center;
    text-align: center;
  }
  .empty h2,
  .no-match h2 {
    margin: 0;
    color: var(--text-base);
    font: 600 15px/22px var(--font-sans);
  }
  .empty p,
  .no-match p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .clear {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 28px;
    margin-top: 6px;
    padding: 0 10px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .clear:hover {
    background: var(--overlay-hover);
  }
  .notice {
    margin: 0 0 12px;
    padding: 10px 12px;
    border: 1px solid var(--state-border-warning);
    border-radius: 6px;
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
    font-size: 13px;
  }
  .quiet {
    margin: 0;
    padding: 24px 12px;
    color: var(--text-muted);
    font-size: 13px;
  }

  /* A narrow window: the page keeps 24 px a side. */
  @media (max-width: 999px) {
    .head,
    .filters,
    .body {
      padding-right: 24px;
      padding-left: 24px;
    }
    .search {
      width: 100%;
    }
  }

  /* A list under 820 px (O2: 768 px, or 1024 px with the rail open): the columns fold into the row. */
  @container rows (max-width: 819px) {
    .head-row {
      display: none;
    }
    .row {
      grid-template-columns: 56px minmax(0, 1fr);
      grid-template-areas:
        "seq outcome"
        "seq claim"
        "seq goal";
      padding: 8px 0;
    }
    .seq {
      grid-area: seq;
      padding-top: 3px;
    }
    .outcome {
      grid-area: outcome;
      flex-flow: row wrap;
      align-items: center;
      padding: 0 12px 4px 0;
    }
    .when-narrow {
      display: inline;
    }
    .claim-cell {
      grid-area: claim;
      padding: 0 12px 2px 0;
    }
    .goal {
      grid-area: goal;
      padding: 0 12px 0 0;
    }
    .row > .when {
      display: none;
    }
  }
</style>
