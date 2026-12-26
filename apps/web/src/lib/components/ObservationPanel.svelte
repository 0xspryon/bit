<script lang="ts">
  /**
   * One observation in full (A17 O3/O4/O7/O8, round obev): the Surface graph's sheet over
   * the list, 480 px, no scrim, holding everything the record holds, in this order — claim
   * and result, interpretation, limitations, untested dimensions, the test (case-based or
   * summary), cited requests, the triage (positives only), where its worker placed it on the
   * surface tree (round ptree), assets, links.
   *
   * Its parts are the observation's own page's too (`screens/Observation.svelte`, A19), which
   * "Open as page" in the top row leads to.
   *
   * The triage box is bit's own: a pending or being-checked positive gets the intent page's
   * triage card with Re-triage, Mark valid and Dismiss…; any other state says where it stands
   * and who decided, in the intent page's words. There is no single "Node" link (review 2):
   * the placement, the assets and the untested dimensions that name a node link to it in the
   * Surface graph.
   */
  import {
    INCONCLUSIVE_REASON_LABELS,
    INCONCLUSIVE_REASON_MEANINGS,
  } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { IconClose } from "../icons";
  import { agoText, requestLabel } from "../observationsText";
  import { pathOf, placeOf } from "../place";
  import CopyButton from "./CopyButton.svelte";
  import ObservationConnections from "./ObservationConnections.svelte";
  import ObservationConclusion from "./ObservationConclusion.svelte";
  import ObservationLinks from "./ObservationLinks.svelte";
  import ObservationTest from "./ObservationTest.svelte";
  import ObservationTriage from "./ObservationTriage.svelte";
  import OpenAsPage from "./OpenAsPage.svelte";
  import OutcomePill from "./OutcomePill.svelte";
  import RecordSection from "./RecordSection.svelte";

  let { app, now }: { app: App; now: number } = $props();

  const page = $derived(app.observations);
  const record = $derived(
    page.record?.row.observationId === page.openId ? page.record : undefined,
  );
  const observation = $derived(record?.observation);
  const row = $derived(record?.row);

  const origin = (): string =>
    typeof location === "undefined" ? "" : location.origin;
  let link = $derived(`${origin()}${pathOf(placeOf(app))}`);
</script>

<aside class="panel" aria-label="Observation detail" data-panel={page.openId}>
  <div class="inner">
    <div class="top">
      {#if row !== undefined}
        <span class="seq mono">#{row.sequence}</span>
        <OutcomePill
          outcome={row.outcome}
          dismissed={row.triage?.status === "dismissed"}
        />
        <span class="faint">{agoText(row.recordedAt, now)}</span>
      {:else}
        <span class="seq mono">{page.openId}</span>
      {/if}
      <span class="spacer"></span>
      <CopyButton
        text={link}
        label="Copy link to this observation"
        glyph="link"
      />
      <OpenAsPage
        {app}
        place={{
          kind: "observation",
          targetId: app.viewTargetId,
          observationId: page.openId,
        }}
      />
      <button
        type="button"
        class="close"
        aria-label="Close"
        onclick={() => page.close()}
      >
        <IconClose width="13" height="13" aria-hidden="true" />
      </button>
    </div>

    {#if page.recordState === "loading" && record === undefined}
      <p class="quiet">Reading the observation…</p>
    {:else if page.recordState === "missing" || page.recordState === "failed"}
      <p class="quiet" role="alert">{page.recordDetail}</p>
    {:else if record !== undefined && observation !== undefined && row !== undefined}
      <div class="claim-block">
        <h2>{observation.testedClaim}</h2>
        {#if observation.resultLine !== null}
          <p class="muted">{observation.resultLine}</p>
        {:else}
          <p class="faint italic">No result line</p>
        {/if}
        {#if observation.outcome === "inconclusive" && observation.inconclusiveReason !== undefined}
          <p class="muted small">
            Inconclusive · <span
              title={INCONCLUSIVE_REASON_MEANINGS[
                observation.inconclusiveReason
              ]}
              >{INCONCLUSIVE_REASON_LABELS[
                observation.inconclusiveReason
              ]}</span
            >
          </p>
        {/if}
        {#if record.connections.length > 0}
          <ObservationConnections {app} {record} />
        {/if}
      </div>

      <ObservationConclusion {app} {record} />
      <ObservationTest {observation} {now} />

      {#if (observation.requests ?? []).length > 0}
        <RecordSection
          title="Cited requests"
          count={(observation.requests ?? []).length}
          data-requests
        >
          <ul>
            {#each observation.requests ?? [] as request (request.caidoId)}
              <li>
                <span class="mono strong">{requestLabel(request.caidoId)}</span>
                <span class="faint">{request.kind}</span>
                {#if request.identifies !== undefined}
                  <span class="tag" data-identifies={request.identifies}
                    >identifies {request.identifies}</span
                  >
                {/if}
                {#if request.whyNotReplayed !== null}
                  <span class="muted small block"
                    >not replayed · {request.whyNotReplayed}</span
                  >
                {/if}
              </li>
            {/each}
          </ul>
        </RecordSection>
      {/if}

      {#if observation.outcome === "positive" && row.triage !== undefined}
        <ObservationTriage {app} {record} triage={row.triage} />
      {/if}

      <ObservationLinks {app} {record} />
    {/if}
  </div>
</aside>

<style>
  .panel {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 5;
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    width: 480px;
    max-width: 100%;
    background: var(--bg-base);
    box-shadow: var(--shadow-sheet);
    animation: slide-in var(--dur-panel) var(--ease-panel);
  }
  @media (max-width: 999px) {
    .panel {
      max-width: 92%;
    }
  }
  @keyframes slide-in {
    from {
      transform: translateX(100%);
    }
  }
  .inner {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 18px;
    min-height: 0;
    padding: 16px 20px 20px;
    overflow-y: auto;
    overscroll-behavior: contain;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
  }
  .top {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .seq {
    font: 600 14px/20px var(--font-mono);
  }
  .spacer {
    flex: 1;
  }
  .close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    cursor: pointer;
  }
  .close:hover {
    background: var(--overlay-hover);
  }
  .claim-block {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  h2 {
    margin: 0;
    font: 600 16px/24px var(--font-sans);
    overflow-wrap: anywhere;
  }
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  ul {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    overflow-wrap: anywhere;
  }
  .muted {
    color: var(--text-muted);
  }
  .faint {
    color: var(--text-faint);
  }
  .italic {
    font-style: italic;
  }
  .small {
    font-size: 12px;
    line-height: 18px;
  }
  .block {
    display: block;
  }
  .mono {
    font-family: var(--font-mono);
    font-size: 12px;
  }
  .strong {
    font-weight: 600;
  }
  .tag {
    padding: 0 6px;
    border: 1px solid var(--border-base);
    border-radius: 4px;
    color: var(--text-muted);
    font-size: 11px;
  }
  .quiet {
    color: var(--text-muted);
  }
</style>
