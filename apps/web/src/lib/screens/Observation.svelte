<script lang="ts">
  /**
   * One observation on its own page (A19, round obspage): `/t/<id>/observations/<obs>`, from
   * the panel's "Open as page". The panel's record, in the panel's parts, laid out for the
   * width: the claim and its result; what the worker concluded and then the test in the wide
   * column; the supporting facts — triage, cited requests, placement, assets, links — beside
   * them, or between the two when the page is narrow, before the long test.
   *
   * The whole page scrolls as one, the header too: a claim can run to four lines and is
   * never cut. Its record is the one the panel reads, so a live record moves it the same way;
   * nothing the operator typed or folded is lost to that.
   */
  import {
    INCONCLUSIVE_REASON_LABELS,
    INCONCLUSIVE_REASON_MEANINGS,
  } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import Button from "../components/Button.svelte";
  import CitedRequests from "../components/CitedRequests.svelte";
  import CopyButton from "../components/CopyButton.svelte";
  import ObservationConclusion from "../components/ObservationConclusion.svelte";
  import ObservationLinks from "../components/ObservationLinks.svelte";
  import ObservationTest from "../components/ObservationTest.svelte";
  import ObservationTriage from "../components/ObservationTriage.svelte";
  import OutcomePill from "../components/OutcomePill.svelte";
  import PlaceLink from "../components/PlaceLink.svelte";
  import { IconArrowLeft } from "../icons";
  import { agoText } from "../observationsText";
  import { observationListPlace, pathOf, placeOf } from "../place";

  let { app }: { app: App } = $props();

  const page = $derived(app.observations);
  const record = $derived(
    page.record?.row.observationId === page.openId ? page.record : undefined,
  );
  const observation = $derived(record?.observation);
  const row = $derived(record?.row);
  const requests = $derived(observation?.requests ?? []);
  /** A positive's triage; no other outcome has one. */
  const triage = $derived(row?.outcome === "positive" ? row.triage : undefined);
  /** Read once per answer, so "14m ago" does not tick under the reader. */
  const now = $derived.by(() => {
    void record;
    return Date.now();
  });

  const origin = (): string =>
    typeof location === "undefined" ? "" : location.origin;
</script>

{#snippet bone(width: string, height = 14)}
  <div class="bone" style:width style:height="{height}px"></div>
{/snippet}

<div class="page">
  <div class="scroll">
    <header>
      <div class="inner">
        <PlaceLink
          {app}
          cls="back"
          place={observationListPlace(app)}
          onfollow={() => page.closePage()}
          ><IconArrowLeft
            width="13"
            height="13"
            aria-hidden="true"
          />Observations</PlaceLink
        >
        {#if observation !== undefined && row !== undefined}
          <div class="id-line">
            <span class="seq">#{row.sequence}</span>
            <OutcomePill
              outcome={row.outcome}
              dismissed={row.triage?.status === "dismissed"}
            />
            <span class="faint">{agoText(row.recordedAt, now)}</span>
            <span class="spacer"></span>
            <CopyButton
              text={`${origin()}${pathOf(placeOf(app))}`}
              label="Copy link to this observation"
              words="Copy link"
              glyph="link"
            />
          </div>
          <h1>{observation.testedClaim}</h1>
          <p class={["result", observation.resultLine === null && "none"]}>
            {observation.resultLine ?? "No result line"}
          </p>
          {#if observation.outcome === "inconclusive" && observation.inconclusiveReason !== undefined}
            <p class="reason">
              <strong
                >Inconclusive · {INCONCLUSIVE_REASON_LABELS[
                  observation.inconclusiveReason
                ]}</strong
              >
              {INCONCLUSIVE_REASON_MEANINGS[observation.inconclusiveReason]}
            </p>
          {/if}
        {:else if page.recordState !== "missing" && page.recordState !== "failed"}
          <div class="bones" aria-hidden="true">
            {@render bone("180px", 20)}
            {@render bone("70%", 22)}
            {@render bone("52%", 22)}
            {@render bone("44%")}
          </div>
        {/if}
      </div>
    </header>

    {#if record !== undefined && observation !== undefined}
      <div class="body">
        <div class="concluded">
          <ObservationConclusion {app} {record} page />
        </div>
        <aside aria-label="Supporting facts">
          {#if triage !== undefined || requests.length > 0}
            <div class="facts">
              {#if triage !== undefined}
                <ObservationTriage {app} {record} {triage} page />
              {/if}
              {#if requests.length > 0}
                <CitedRequests {requests} />
              {/if}
            </div>
          {/if}
          <ObservationLinks {app} {record} page />
        </aside>
        <div class="tested">
          <ObservationTest {observation} {now} page />
        </div>
      </div>
    {:else if page.recordState === "missing"}
      <section class="gone" data-part="missing">
        <h2>No such observation</h2>
        <p>{page.recordDetail} The link may be from another target.</p>
        <Button size="sm" onclick={() => page.closePage()}
          >Back to Observations</Button
        >
      </section>
    {:else if page.recordState === "failed"}
      <section class="gone" data-part="failed">
        <p role="alert">{page.recordDetail}</p>
        <Button size="sm" onclick={() => void page.open(page.openId)}
          >Try again</Button
        >
      </section>
    {:else}
      <div class="body" data-part="loading">
        <span class="visually-hidden" role="status"
          >Reading the observation…</span
        >
        <div class="concluded bones" aria-hidden="true">
          {@render bone("120px", 10)}
          {@render bone("100%")}
          {@render bone("94%")}
          {@render bone("60%")}
        </div>
        <div class="aside bones" aria-hidden="true">
          {@render bone("120px", 10)}
          {@render bone("100%")}
          {@render bone("80%")}
        </div>
        <div class="tested bones" aria-hidden="true">
          {@render bone("120px", 10)}
          {@render bone("100%", 180)}
        </div>
      </div>
    {/if}
  </div>
</div>

<style>
  .page {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    container-type: inline-size;
  }
  .scroll {
    --side: 40px;
    flex: 1;
    min-height: 0;
    overflow: hidden auto;
  }
  p {
    margin: 0;
  }
  /* ── Header ──────────────────────────────────────────────────────────── */
  header {
    padding: 20px var(--side) 22px;
    border-bottom: 1px solid var(--border-base);
    overflow-wrap: anywhere;
  }
  .inner {
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-width: 1180px;
  }
  .inner :global(.back) {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    gap: 6px;
    height: 24px;
    margin-left: -2px;
    padding: 0 6px 0 2px;
    border-radius: var(--radius-sm);
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
    text-decoration: none;
  }
  .inner :global(.back:hover) {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
  .id-line {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .seq {
    font: 600 14px/20px var(--font-mono);
  }
  .faint {
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .spacer {
    flex: 1;
  }
  h1 {
    max-width: 900px;
    margin: 0;
    color: var(--text-base);
    font: 600 22px/30px var(--font-sans);
    letter-spacing: -0.005em;
    text-wrap: pretty;
  }
  .result {
    max-width: 860px;
    color: var(--text-muted);
    font: 400 14px/22px var(--font-sans);
    text-wrap: pretty;
  }
  .result.none {
    color: var(--text-faint);
    font-style: italic;
  }
  .reason {
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .reason strong {
    margin-right: 4px;
    color: var(--text-base);
    font-weight: 500;
  }
  /* ── The record ──────────────────────────────────────────────────────── */
  .body {
    display: grid;
    grid-template:
      "concluded facts" auto "tested facts" 1fr / minmax(0, 1fr)
      340px;
    gap: 32px 48px;
    max-width: 1180px;
    padding: 24px var(--side) 48px;
  }
  .concluded {
    grid-area: concluded;
  }
  .tested {
    grid-area: tested;
  }
  aside,
  .aside {
    grid-area: facts;
  }
  aside,
  .facts {
    display: flex;
    flex-direction: column;
    gap: 22px;
    min-width: 0;
  }
  /* The facts go between the conclusion and the test, two columns of them. */
  @container (max-width: 959px) {
    header,
    .body {
      --side: 24px;
    }
    h1 {
      font: 600 20px/28px var(--font-sans);
    }
    .body {
      grid-template: "concluded" "facts" "tested" / minmax(0, 1fr);
      gap: 24px;
      padding-top: 20px;
      padding-bottom: 40px;
    }
    aside {
      display: grid;
      grid-auto-columns: minmax(0, 1fr);
      grid-auto-flow: column;
      gap: 24px;
      align-items: start;
      padding: 16px 0;
      border: solid var(--border-base);
      border-width: 1px 0;
    }
  }
  /* 768 px with the rail open. */
  @container (max-width: 599px) {
    aside {
      grid-auto-flow: row;
    }
  }
  /* ── Loading, and what could not be shown ────────────────────────────── */
  .bones {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }
  .bone {
    max-width: 100%;
    border-radius: var(--radius-sm);
    background: var(--bg-layer-02);
    animation: shimmer 1.6s ease-in-out infinite;
  }
  @keyframes shimmer {
    50% {
      opacity: 0.45;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .bone {
      animation: none;
    }
  }
  .gone {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    max-width: 440px;
    margin: 0 auto;
    padding: 96px var(--side);
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
    text-align: center;
    overflow-wrap: anywhere;
  }
  .gone h2 {
    margin: 0;
    color: var(--text-base);
    font: 600 15px/22px var(--font-sans);
  }
  .gone p {
    margin-bottom: 4px;
  }
</style>
