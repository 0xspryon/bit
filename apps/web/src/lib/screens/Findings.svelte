<script lang="ts">
  /**
   * A target's findings (A13, findings loop F6a): what its finding intents confirmed, one row
   * each, needs the operator first, then newest. A row opens the finding's page (A14).
   *
   * A finding belongs to the target, not to a goal: every goal's planner sees all of them. A
   * withdrawn one stays in place, dimmed, with the operator's reason; Show withdrawn is on by
   * default. Left out until they exist: verification (v2), proofs and the report pipeline's
   * states (F6b). A report behind its finding reads as behind, never invalid.
   */
  import type { FindingSummary } from "@bit/contracts";
  import Button from "../components/Button.svelte";
  import When from "../components/When.svelte";
  import {
    IconAngleRight,
    IconHistory,
    IconSearch,
    IconWarning,
  } from "../icons";
  import { findingsShown, reportCell } from "../findingsText";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  const findings = $derived(app.findings);
  const view = $derived(findings.view);
  const all = $derived(view?.findings ?? []);
  const withdrawnCount = $derived(
    all.filter((finding) => finding.withdrawnAt !== null).length,
  );
  const shown = $derived(
    findingsShown(all, {
      query: findings.query,
      showWithdrawn: findings.showWithdrawn,
    }),
  );
  const empty = $derived(view !== undefined && all.length === 0);

  const goalsPlace = (): Place => ({
    kind: "target",
    targetId: app.viewTargetId,
  });
  const findingPlace = (finding: FindingSummary): Place => ({
    kind: "finding",
    targetId: app.viewTargetId,
    findingId: finding.findingId,
  });
  const follow = (place: Place, event: MouseEvent) => {
    if (!routedInApp(event)) return;
    event.preventDefault();
    void applyPlace(app, place);
  };
</script>

<div class={["page", app.drawerHidden && "centered"]}>
  <div class="inner">
    <header class="head">
      <div class="titles">
        <h1>Findings</h1>
        <p class="sub">
          Confirmed claims about this target, each stored when its finding
          intent completed positive. Every goal's planner sees all of them.
        </p>
      </div>
      {#if !empty && view !== undefined}
        <div class="actions">
          <span class="search-wrap">
            <IconSearch class="search-icon" width="13" height="13" />
            <input
              class="search"
              type="search"
              aria-label="Search findings"
              placeholder="Search findings"
              bind:value={findings.query}
            />
          </span>
          <label class="switch" for="findings-withdrawn">
            <input
              id="findings-withdrawn"
              type="checkbox"
              role="switch"
              bind:checked={findings.showWithdrawn}
            />
            <span class="track" aria-hidden="true"></span>
            <span class="switch-label"
              >Show withdrawn <span class="n">{withdrawnCount}</span></span
            >
          </label>
        </div>
      {/if}
    </header>

    {#if findings.detail !== "" && view !== undefined}
      <p class="quiet" role="status">{findings.detail}</p>
    {/if}

    {#if view === undefined}
      {#if findings.readState === "failed"}
        <p class="quiet" role="status">{findings.detail}</p>
        <Button onclick={() => void findings.load(app.viewTargetId)}
          >Try again</Button
        >
      {:else}
        <p class="quiet" role="status">Reading this target's findings…</p>
      {/if}
    {:else if empty}
      <section class="card first" data-part="empty">
        <h2>No findings yet</h2>
        <p>
          A finding is what a finding intent proved. A planner opens a finding
          intent when observations point at one flaw, declaring up front what a
          worker must see when the claim holds, what it sees when it does not,
          and a negative control. When a worker's run confirms every marker and
          the triager accepts the requests it cites, the intent completes
          positive and bit stores the finding here: its claim, the observations
          that confirmed it and the requests they cite.
        </p>
        <p>
          From then on the main agent may qualify it as later observations
          narrow or widen it, and you may withdraw it with a reason. Nothing
          else changes a finding.
        </p>
        <p>
          <a
            class="to-goals"
            href={pathOf(goalsPlace())}
            onclick={(event) => follow(goalsPlace(), event)}>Go to Goals</a
          >
          to see what this target's planners are working on.
        </p>
      </section>
    {:else}
      <div class="table" aria-label="Findings">
        <div class="tr th" aria-hidden="true">
          <span>Finding</span>
          <span>Report</span>
          <span>Confirmed</span>
        </div>
        {#if shown.length === 0}
          <p class="quiet none" role="status">
            {findings.query.trim() === ""
              ? "Every finding is withdrawn, and withdrawn ones are hidden."
              : `No finding matches “${findings.query.trim()}”.`}
          </p>
        {/if}
        {#each shown as finding (finding.findingId)}
          {@const cell = reportCell(
            finding.report,
            finding.revision,
            finding.withdrawnAt !== null,
          )}
          {@const place = findingPlace(finding)}
          <a
            class={["tr", "row", finding.withdrawnAt !== null && "withdrawn"]}
            data-finding={finding.findingId}
            href={pathOf(place)}
            onclick={(event) => follow(place, event)}
          >
            <span class="cell what">
              <span class="id mono">{finding.findingId}</span>
              <span class="texts">
                <span class="claim">{finding.claim}</span>
                <span class="from">
                  <span class="goal"
                    >{finding.sourceGoal.title}{finding.sourceGoal.ended
                      ? " (ended)"
                      : ""}</span
                  >
                  <span class="sep" aria-hidden="true">›</span>
                  <span class="intent mono"
                    >{finding.sourceIntent.question}</span
                  >
                </span>
                {#if finding.withdrawnAt !== null}
                  <span class="reason" data-part="withdrawn"
                    >Withdrawn <When at={finding.withdrawnAt} />: {finding.withdrawReason}</span
                  >
                {/if}
              </span>
            </span>
            <!-- The tone is prefixed: a bare "none" picked up the empty state's .none padding. -->
            <span class={["cell", "report", `tone-${cell.tone}`]}>
              <span class="label">
                {#if cell.tone === "attention"}<IconWarning
                    width="12"
                    height="12"
                  />{:else if cell.tone === "behind"}<IconHistory
                    width="12"
                    height="12"
                  />{/if}
                {cell.label}
              </span>
              {#if cell.sub !== ""}<span class="report-sub">{cell.sub}</span
                >{/if}
            </span>
            <span class="cell when mono"><When at={finding.createdAt} /></span>
            <IconAngleRight class="chev" width="12" height="12" />
          </a>
        {/each}
      </div>
      <p class="foot quiet">
        {all.length}
        {all.length === 1 ? "finding" : "findings"}
        {#if view.needsYou > 0}· {view.needsYou} need{view.needsYou === 1
            ? "s"
            : ""} your attention{/if}
        {#if withdrawnCount > 0}· {withdrawnCount} withdrawn{/if}
      </p>
    {/if}
  </div>
</div>

<style>
  .page {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow: auto;
    container-type: inline-size;
  }
  .inner {
    box-sizing: border-box;
    max-width: 1180px;
    margin: 0 auto;
    padding: 28px 24px 56px;
    /* One long unbroken token in agent text wraps inside its column (F6a review 1, L4). */
    overflow-wrap: anywhere;
  }
  .head {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    margin-bottom: 20px;
    flex-wrap: wrap;
  }
  .titles {
    flex: 1;
    min-width: 260px;
  }
  h1 {
    margin: 0 0 6px;
    font: 530 24px/32px var(--font-sans);
    letter-spacing: -0.01em;
    color: var(--text-base);
  }
  .sub {
    margin: 0;
    max-width: 680px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
  }
  .actions {
    display: flex;
    flex: none;
    align-items: center;
    gap: 16px;
  }
  .search-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }
  .search-wrap :global(.search-icon) {
    position: absolute;
    left: 10px;
    color: var(--icon-muted);
    pointer-events: none;
  }
  .search {
    box-sizing: border-box;
    width: 220px;
    height: 34px;
    padding: 0 10px 0 30px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
  }
  .search::placeholder {
    color: var(--text-faint);
  }
  .switch {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
  }
  .switch input {
    position: absolute;
    opacity: 0;
    width: 1px;
    height: 1px;
  }
  .track {
    position: relative;
    flex: none;
    width: 30px;
    height: 18px;
    border-radius: 9px;
    background: var(--bg-layer-03);
  }
  .track::after {
    content: "";
    position: absolute;
    top: 3px;
    left: 3px;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: var(--text-muted);
    transition: transform var(--dur-hover) ease-out;
  }
  .switch input:checked + .track {
    background: var(--bg-inverse);
  }
  .switch input:checked + .track::after {
    transform: translateX(12px);
    background: var(--text-inverse);
  }
  .switch input:focus-visible + .track {
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
  }
  .switch-label {
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
    white-space: nowrap;
  }
  .n {
    margin-left: 2px;
    color: var(--text-faint);
    font: 500 11px/16px var(--font-mono);
  }
  .quiet {
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .none {
    margin: 0;
    padding: 18px 16px;
  }
  .mono {
    font-family: var(--font-mono);
  }

  .card {
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
  }
  .first {
    padding: 18px 20px;
    max-width: 760px;
  }
  .first h2 {
    margin: 0 0 6px;
    font: 530 14px/20px var(--font-sans);
    color: var(--text-base);
  }
  .first p {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
  }
  .first p + p {
    margin-top: 10px;
  }
  .to-goals {
    color: var(--text-base);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
  }
  .to-goals:hover {
    text-decoration-color: currentColor;
  }

  /* ── The table: three columns wide, stacked under 900px of page ───────── */
  .table {
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
    overflow: hidden;
  }
  .tr {
    position: relative;
    display: grid;
    grid-template-columns: minmax(0, 1fr) 240px 96px;
    gap: 16px;
    padding: 12px 36px 12px 12px;
  }
  .th {
    padding-top: 10px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--border-base);
    color: var(--text-faint);
    font: 500 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .row {
    color: inherit;
    text-decoration: none;
  }
  .row + .row {
    border-top: 1px solid var(--border-muted);
  }
  .row:hover {
    background: var(--bg-layer-02);
  }
  .row:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .row.withdrawn .what,
  .row.withdrawn .report,
  .row.withdrawn .when {
    opacity: 0.55;
  }
  .row :global(.chev) {
    position: absolute;
    top: 16px;
    right: 14px;
    color: var(--icon-faint);
  }
  .what {
    display: flex;
    gap: 14px;
    min-width: 0;
  }
  .id {
    flex: none;
    width: 34px;
    padding-top: 1px;
    color: var(--text-muted);
    font: 500 12px/18px var(--font-mono);
  }
  .texts {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  /* Clamped in a row: the finding's page holds the claim whole (L4). */
  .claim {
    display: -webkit-box;
    overflow: hidden;
    color: var(--text-base);
    font: 530 13px/19px var(--font-sans);
    text-wrap: pretty;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
  }
  .from {
    display: flex;
    gap: 6px;
    min-width: 0;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .goal {
    flex: none;
    max-width: 40%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .intent {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 11.5px;
  }
  .sep {
    color: var(--text-faint);
  }
  .reason {
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .report {
    display: flex;
    flex-direction: column;
    gap: 2px;
    font: 400 12px/17px var(--font-sans);
    color: var(--text-muted);
  }
  .report .label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .report.tone-attention .label {
    color: var(--state-fg-warning);
    font-weight: 530;
  }
  .report.tone-behind .label {
    color: var(--text-base);
    font-weight: 530;
  }
  .report-sub {
    color: var(--text-faint);
    font-size: 11.5px;
  }
  .when {
    color: var(--text-muted);
    font-size: 11.5px;
    line-height: 18px;
  }
  .foot {
    margin: 10px 2px 0;
  }

  @container (max-width: 900px) {
    .tr {
      grid-template-columns: minmax(0, 1fr);
      gap: 6px;
    }
    .th span:not(:first-child) {
      display: none;
    }
    .report,
    .when {
      padding-left: 48px;
    }
    .report {
      flex-direction: row;
      flex-wrap: wrap;
      gap: 2px 10px;
    }
  }
</style>
