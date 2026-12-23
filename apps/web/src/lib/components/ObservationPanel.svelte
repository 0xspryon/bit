<script lang="ts">
  /**
   * One observation in full (A17 O3/O4/O7/O8, round obev): the Surface graph's sheet over
   * the list, 480 px, no scrim, holding everything the record holds, in this order — claim
   * and result, interpretation, limitations, untested dimensions, the test (case-based or
   * summary), cited requests, the triage (positives only), where its worker placed it on the
   * surface tree (round ptree), assets, links.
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
    TRIAGE_CAUSE_LABELS,
    shortAttemptId,
    type ObservationActor,
    type ObservationRelationship,
  } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { clockText } from "../dates";
  import { IconClose } from "../icons";
  import { contestedLine, requestLabel, triageLine } from "../observationsText";
  import { pathOf, placeOf, type Place } from "../place";
  import CopyButton from "./CopyButton.svelte";
  import TriagePendingCard from "./TriagePendingCard.svelte";

  let {
    app,
    now,
    follow,
  }: {
    app: App;
    now: number;
    /** Follows an in-app link (a plain click), or leaves it to the browser. */
    follow: (place: Place, event: MouseEvent) => void;
  } = $props();

  const page = $derived(app.observations);
  const record = $derived(
    page.record?.row.observationId === page.openId ? page.record : undefined,
  );
  const observation = $derived(record?.observation);
  const row = $derived(record?.row);
  const targetId = $derived(app.viewTargetId);

  const origin = (): string =>
    typeof location === "undefined" ? "" : location.origin;
  let link = $derived(`${origin()}${pathOf(placeOf(app))}`);

  /** "14 min ago", "3 h ago", or a day. */
  const ago = (at: number): string => {
    const minutes = Math.floor((now - at) / 60_000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${String(minutes)}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${String(hours)}h ago`;
    return `${String(Math.floor(hours / 24))}d ago`;
  };

  /** "14:02–14:03 today". */
  const windowText = (start: number, end: number): string => {
    const day = new Date(start).toDateString();
    const today = new Date(now).toDateString();
    return `${clockText(start)}–${clockText(end)}${day === today ? " today" : ` ${new Date(start).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`}`;
  };

  /** Every actor of the cases, once each, in the order they first appear. */
  const actorsOf = (
    cases: readonly { readonly actors: readonly ObservationActor[] }[],
  ): readonly ObservationActor[] => {
    const seen = new Map<string, ObservationActor>();
    for (const each of cases)
      for (const actor of each.actors)
        if (!seen.has(actor.id)) seen.set(actor.id, actor);
    return [...seen.values()];
  };
  const relationshipsOf = (
    cases: readonly {
      readonly relationships: readonly ObservationRelationship[];
    }[],
  ): readonly ObservationRelationship[] => {
    const seen = new Map<string, ObservationRelationship>();
    for (const each of cases)
      for (const relation of each.relationships)
        seen.set(
          `${relation.subject} ${relation.relation} ${relation.object}`,
          relation,
        );
    return [...seen.values()];
  };

  const surfacePlace = (node: string): Place => ({
    kind: "surface",
    targetId,
    ...(row?.goalId === null || row?.goalId === undefined
      ? {}
      : { goal: row.goalId }),
    node,
  });

  /** The goal, the intent (on the observation) and the attempt's transcript. */
  let links = $derived.by(() => {
    if (record === undefined || record.row.goalId === null) return undefined;
    const goalId = record.row.goalId;
    const goal: Place = { kind: "goal", targetId, goalId, tab: "overview" };
    const intent: Place = {
      kind: "goal",
      targetId,
      goalId,
      tab: "intents",
      intent: record.intent.intentId,
      observation: record.row.observationId,
    };
    const attempt: Place = {
      kind: "attempt",
      targetId,
      attemptId: record.attempt.attemptId,
      goalId,
      intentId: record.intent.intentId,
    };
    return { goal, intent, attempt };
  });

  /** "Triager", "You", or "not decided yet". */
  const decider = (decidedBy: string | null): string =>
    decidedBy === "operator"
      ? "You"
      : decidedBy === null
        ? "not decided yet"
        : "Triager";
</script>

<aside class="panel" aria-label="Observation detail" data-panel={page.openId}>
  <div class="inner">
    <div class="top">
      {#if row !== undefined}
        <span class="seq mono">#{row.sequence}</span>
        <span
          class={[
            "pill",
            row.outcome,
            row.triage?.status === "dismissed" && "dismissed",
          ]}
          ><span class="glyph" aria-hidden="true"
            >{row.outcome === "positive"
              ? "+"
              : row.outcome === "negative"
                ? "−"
                : "?"}</span
          >{row.outcome}</span
        >
        <span class="faint">{ago(row.recordedAt)}</span>
      {:else}
        <span class="seq mono">{page.openId}</span>
      {/if}
      <span class="spacer"></span>
      <CopyButton
        text={link}
        label="Copy link to this observation"
        glyph="link"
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
      </div>

      <section>
        <h3>Interpretation</h3>
        <p>{observation.interpretation}</p>
      </section>

      {#if observation.limitations.length > 0}
        <section>
          <h3>Limitations</h3>
          {#if observation.limitations.length === 1}
            <p class="muted">{observation.limitations[0]}</p>
          {:else}
            <ul class="muted">
              {#each observation.limitations as limitation, index (index)}
                <li>{limitation}</li>
              {/each}
            </ul>
          {/if}
        </section>
      {/if}

      {#if record.dimensions.length > 0}
        <section>
          <h3>Untested dimensions</h3>
          <ul>
            {#each record.dimensions as dimension (dimension.address)}
              <li>
                {dimension.text}
                {#if dimension.about !== undefined}
                  <a
                    class="node-link mono"
                    href={pathOf(surfacePlace(dimension.about))}
                    onclick={(event) =>
                      follow(surfacePlace(dimension.about ?? ""), event)}
                    >{dimension.about}</a
                  >
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      {#if observation._tag === "caseBased"}
        <section data-format="caseBased">
          <h3>Test · case-based</h3>
          {#if observation.setup !== ""}
            <p>{observation.setup}</p>
          {/if}
          <h4>Actors</h4>
          <ul class="plain">
            {#each actorsOf(observation.cases) as actor (actor.id)}
              <li>
                <span class="mono strong">{actor.id}</span>
                {actor.account ?? "unauthenticated"}{actor.role === null
                  ? ""
                  : ` · ${actor.role}`} · {actor.clientIdentity}
              </li>
            {/each}
          </ul>
          {#if relationshipsOf(observation.cases).length > 0}
            <h4>Relationships</h4>
            <ul class="plain">
              {#each relationshipsOf(observation.cases) as relation, index (index)}
                <li>
                  <span class="mono">{relation.subject}</span> ·
                  <span class="muted">{relation.relation}</span> ·
                  <span class="mono">{relation.object}</span>
                </li>
              {/each}
            </ul>
          {/if}
          {#each observation.cases as testCase (testCase.id)}
            <div class="case" data-case={testCase.id}>
              <p class="case-head">
                <span class="mono strong">{testCase.id}</span>
                {testCase.purpose}
              </p>
              <dl>
                <dt>Time window</dt>
                <dd>{windowText(testCase.windowStart, testCase.windowEnd)}</dd>
                <dt>Test bounds</dt>
                <dd>{testCase.testBounds}</dd>
                <dt>Configuration</dt>
                <dd>{testCase.configuration}</dd>
              </dl>
              <ol class="actions">
                {#each testCase.actions as action, index (index)}
                  <li>
                    <p class="action-head">
                      <span class="mono strong">{action.actorId}</span>
                      <span class="mono">{action.method} {action.endpoint}</span
                      >
                      <span class="faint"
                        >{action.requestCount}
                        {action.requestCount === 1
                          ? "request"
                          : "requests"}</span
                      >
                    </p>
                    <p class="muted">{action.description}</p>
                    <p>{action.observedBehavior}</p>
                    {#if action.evidenceRefs.length > 0}
                      <p class="faint small">
                        Evidence <span class="mono"
                          >{action.evidenceRefs.join(" · ")}</span
                        >
                      </p>
                    {/if}
                  </li>
                {/each}
              </ol>
              {#if testCase.limitations.length > 0}
                <p class="faint small">Limitations</p>
                <ul class="muted small">
                  {#each testCase.limitations as limitation, index (index)}
                    <li>{limitation}</li>
                  {/each}
                </ul>
              {/if}
            </div>
          {/each}
        </section>
      {:else}
        <section data-format="summary">
          <h3>Test · summary</h3>
          <dl>
            <dt>Endpoint</dt>
            <dd class="mono">{observation.conditions.endpoint}</dd>
            <dt>Account</dt>
            <dd>{observation.conditions.account}</dd>
            <dt>Client identity</dt>
            <dd>{observation.conditions.clientIdentity}</dd>
            <dt>Method</dt>
            <dd class="mono">{observation.conditions.method}</dd>
            <dt>Configuration</dt>
            <dd>{observation.conditions.configuration}</dd>
            <dt>Time window</dt>
            <dd>
              {windowText(
                observation.conditions.windowStart,
                observation.conditions.windowEnd,
              )}
            </dd>
            <dt>Requests</dt>
            <dd class="mono">{observation.conditions.requestCount}</dd>
          </dl>
          <p>{observation.observedBehavior}</p>
          {#if observation.evidenceRefs.length > 0}
            <p class="faint small">
              Evidence <span class="mono"
                >{observation.evidenceRefs.join(" · ")}</span
              >
            </p>
          {/if}
        </section>
      {/if}

      {#if (observation.requests ?? []).length > 0}
        <section data-requests>
          <h3>
            Cited requests <span class="count mono"
              >{(observation.requests ?? []).length}</span
            >
          </h3>
          <ul class="plain">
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
        </section>
      {/if}

      {#if observation.outcome === "positive" && row.triage !== undefined}
        {@const state = row.triage}
        <section data-triage-box={state.status}>
          <h3>Triage</h3>
          {#if (state.status === "pending" || state.status === "checking") && record.triage !== undefined}
            <TriagePendingCard
              {app}
              triage={record.triage}
              workerRunning={record.attempt.running}
            />
          {:else}
            <p
              class={["triage-state", state.status]}
              data-triage-word={triageLine(state)}
            >
              {triageLine(state)}
            </p>
            <dl>
              {#if state.cause !== null}
                <dt>Cause</dt>
                <dd>{TRIAGE_CAUSE_LABELS[state.cause]}</dd>
              {/if}
              <dt>Decided by</dt>
              <dd>{decider(state.decidedBy)}</dd>
            </dl>
          {/if}
          {#if state.contested !== undefined}
            <p class="warning" data-contested>
              {contestedLine(state.contested)}
            </p>
          {/if}
        </section>
      {/if}

      {#if record.placedOn !== null}
        <section>
          <h3>Placed on</h3>
          <p data-placed-on>
            <a
              class="mono"
              href={pathOf(surfacePlace(record.placedOn))}
              onclick={(event) =>
                follow(surfacePlace(record.placedOn ?? ""), event)}
              >{record.placedOn}</a
            >
          </p>
        </section>
      {/if}

      {#if record.assets.length > 0}
        <section>
          <h3>Assets <span class="count mono">{record.assets.length}</span></h3>
          <ul class="plain">
            {#each record.assets as asset (`${asset.assetId}:${asset.relation}`)}
              <li>
                {#if asset.nodePath !== null}
                  <a
                    class="mono"
                    href={pathOf(surfacePlace(asset.nodePath))}
                    onclick={(event) =>
                      follow(surfacePlace(asset.nodePath ?? ""), event)}
                    >{asset.identity}</a
                  >
                {:else}
                  <span class="mono">{asset.identity}</span>
                {/if}
                <span class="faint">{asset.relation}</span>
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      <section>
        <h3>Links</h3>
        <dl class="links">
          {#if links !== undefined}
            <dt>Goal</dt>
            <dd>
              <a
                href={pathOf(links.goal)}
                onclick={(event) => follow(links.goal, event)}
                >{row.goalTitle ?? row.goalId}</a
              >
            </dd>
            <dt>Intent</dt>
            <dd>
              <a
                href={pathOf(links.intent)}
                onclick={(event) => follow(links.intent, event)}
                >{record.intent.question}</a
              >
            </dd>
            <dt>Attempt</dt>
            <dd>
              <a
                class="mono"
                href={pathOf(links.attempt)}
                onclick={(event) => follow(links.attempt, event)}
                >{record.attempt.definitionId ?? "worker"} · {shortAttemptId(
                  record.attempt.attemptId,
                )}</a
              >
            </dd>
          {/if}
        </dl>
      </section>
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
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    box-sizing: border-box;
    height: 20px;
    padding: 0 7px;
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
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
  .pill.positive.dismissed {
    border-color: var(--border-strong);
    color: var(--text-faint);
    text-decoration: line-through;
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
  section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  h3 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--text-muted);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  h4 {
    margin: 4px 0 0;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
  }
  .count {
    color: var(--text-faint);
    font-weight: 400;
    letter-spacing: 0;
  }
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  ul,
  ol {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: 0 0 0 16px;
  }
  ul.plain {
    gap: 4px;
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
  dl {
    display: grid;
    grid-template-columns: 120px minmax(0, 1fr);
    gap: 4px 12px;
    margin: 0;
  }
  dt {
    color: var(--text-muted);
    font-size: 12px;
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .case {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-layer-01);
  }
  .case-head {
    font-weight: 500;
  }
  .actions {
    gap: 10px;
  }
  .action-head {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .tag {
    padding: 0 6px;
    border: 1px solid var(--border-base);
    border-radius: 4px;
    color: var(--text-muted);
    font-size: 11px;
  }
  .triage-state {
    font-weight: 500;
  }
  .triage-state.valid {
    color: var(--state-fg-success);
  }
  .triage-state.dismissed {
    color: var(--text-faint);
    font-weight: 400;
  }
  .warning {
    color: var(--state-fg-warning);
    font-size: 12px;
  }
  .node-link {
    margin-left: 4px;
  }
  a {
    color: var(--text-base);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
  }
  a:hover {
    text-decoration-color: currentColor;
  }
  .links dd a {
    overflow-wrap: anywhere;
  }
  .quiet {
    color: var(--text-muted);
  }
</style>
