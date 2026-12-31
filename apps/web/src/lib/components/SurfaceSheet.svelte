<script lang="ts">
  /**
   * The Surface graph's node sheet (SGP, design S1/S4, F3c): what bit holds on one node,
   * read-only.
   *
   * **One goal:** the breadcrumb, the node, its canonical path, then its Questions,
   * Intents, Observations and Constraints, each with its count. Every list is the node's
   * own — nothing is gathered from below it — and every record is shown as the server
   * returned it: there is no action on any of them. Each count is its list's length, and
   * the Questions list holds the open questions only, so its count is the row's Q. Only
   * the observation list scrolls (S4); the sections around it stay put.
   *
   * **The whole target:** the page lists questions, intents and observations one goal at a
   * time, so this view shows the row's numbers as tiles — the node's own, and how many more
   * are inside it — the node's constraints (which belong to the target), and a line pointing
   * at the goal picker.
   *
   * **Path segments (round graphids).** A template (`{id}`) stands for the raw segments merged
   * into it, by its shape, by a round's butler or by the operator. The sheet lists them and
   * offers to take one out; the page asks first. A segment taken out stays out.
   *
   * **Scope and Assets, in both views (round estate).** What the Assets page's Estate tab
   * said of an asset is here, on the node the asset hangs on: the node's scope chip with
   * the sentence that decided it, each asset with where it came from (the attempt that
   * found it, or the page it was imported from, its sightings, "not yet seen"), the
   * observations linked to it — the ones that tested it and the ones that used it, each a
   * link — and the two controls a label has — the host's (every asset on that host, now
   * and later) and one asset's (that one asset). With taking a segment out these are the
   * sheet's only actions; a refusal shows beside them. The asset list scrolls inside itself, as the observation
   * list does.
   *
   * An asset's observations are not the Observations section's: that one holds what tested
   * the node (or was placed on it) for the chosen goal, and leaves out what only used it.
   *
   * **A label's control keeps the focus.** While a change is out the controls say so
   * (`aria-disabled`) and stay focusable; an asset's control is one button that changes its
   * words; and the host's Clear label, which goes once it worked, hands the focus to the
   * host's other control.
   */
  import {
    ASSET_LABEL_REACH,
    HOST_LABEL_REACH,
    INCONCLUSIVE_REASON_LABELS,
    INCONCLUSIVE_REASON_MEANINGS,
    INTENT_KIND_LABELS,
    describeScopeState,
    type AssetObservationView,
    type AssetView,
    type ConstraintView,
    type InconclusiveReason,
    type ObservationOutcome,
    type ScopeLabelDraft,
    type SurfaceNodeCounts,
    type SurfaceNodeObservation,
    type SurfaceNodeQuestion,
    type SurfaceNodeRecordsView,
  } from "@bit/contracts";
  import { WORKER_REFUSED } from "../observationsText";
  import { untrack } from "svelte";

  import CopyButton from "./CopyButton.svelte";
  import SurfaceBadge from "./SurfaceBadge.svelte";
  import { IconClose, IconGoal } from "../icons";
  import { agoText } from "../plannerChannels";
  import {
    SCOPE_CHIP_LABELS,
    assetAction,
    assetLabel,
    assetsText,
    chipOf,
    foundBy,
    hostAction,
    notYetSeen,
    observedText,
    scopeReason,
    sightingsText,
    unlistedText,
    type GraphNode,
    type NodeTemplate,
  } from "../surfaceGraph";
  import type { SurfaceReadState } from "../surfaceGraph.svelte";

  let {
    node,
    assetsKnown,
    ancestors,
    wholeTarget,
    counts,
    splitting,
    splitRefusal,
    ontakeout,
    records,
    recordsState,
    recordsDetail,
    constraints,
    link,
    scopeBusy,
    scopeRefusal,
    scopeRefusalContradiction,
    observationHref,
    onobservation,
    onlabel,
    onselect,
    onclose,
    onpickgoal,
  }: {
    node: GraphNode;
    /** The target's assets were read: without them, none listed does not mean none. */
    assetsKnown: boolean;
    /** The node's drawn ancestors, host first. */
    ancestors: readonly GraphNode[];
    wholeTarget: boolean;
    /** What the page counts on the node; undefined while it is being read. */
    counts: SurfaceNodeCounts | undefined;
    /** A segment is being taken out: the buttons wait. */
    splitting: boolean;
    /** Why the last one was not taken out, or "". */
    splitRefusal: string;
    /** Asks to take one raw segment out of a template. */
    ontakeout: (template: NodeTemplate, segment: string) => void;
    records: SurfaceNodeRecordsView | undefined;
    recordsState: SurfaceReadState;
    recordsDetail: string;
    /** The node's own constraints. */
    constraints: readonly ConstraintView[];
    /** A link that opens the page on this node. */
    link: string;
    /** A scope change is out: the controls wait. */
    scopeBusy: boolean;
    /** The server's refusal of the last scope change, or "". */
    scopeRefusal: string;
    /** Whether that refusal is the contradiction, the one danger-red case. */
    scopeRefusalContradiction: boolean;
    /** The address of one observation's own page. */
    observationHref: (observationId: string) => string;
    /** A press on that link: the page routes it, or leaves it to the browser. */
    onobservation: (observationId: string, event: MouseEvent) => void;
    /** Sets, changes or clears one scope label. */
    onlabel: (draft: ScopeLabelDraft) => void;
    onselect: (path: string) => void;
    onclose: () => void;
    onpickgoal: () => void;
  } = $props();

  /** Read once per open, so "14 min ago" does not tick while the sheet is up. */
  let now = $derived.by(() => {
    void records;
    return Date.now();
  });

  /** The node's open questions, as the server listed them (it lists no answered one). */
  let questions = $derived<readonly SurfaceNodeQuestion[]>(
    records?.questions ?? [],
  );
  /** Newest first. */
  let observations = $derived<SurfaceNodeObservation[]>(
    records === undefined
      ? []
      : [...records.observations].sort(
          (a, b) => b.recordedAt - a.recordedAt || b.sequence - a.sequence,
        ),
  );
  let intents = $derived(records?.intents ?? []);

  /** A crumb says an operation with its method, as its path does: `GET /api/orders/{id}`. */
  const crumbOf = (each: GraphNode): string =>
    each.badgeKind === "method" ? `${each.badge} ${each.name}` : each.name;

  /** Why the chip says what it says, and the node that sentence is about. */
  let reason = $derived(scopeReason(node, ancestors));
  /** The host's own control, on a host's sheet. */
  let hostControl = $derived(
    node.level === "host" ? hostAction(node) : undefined,
  );
  /** The host label that decided, when one did: what Clear label withdraws. */
  let hostLabelled = $derived(
    node.level === "host" && node.hostScope?.by._tag === "hostLabel",
  );

  /** One asset's control: Clear label while its own label decides, else Exclude or Include. */
  const labelAsset = (asset: AssetView): void => {
    onlabel(
      asset.scope.by._tag === "assetLabel"
        ? {
            subject: { _tag: "asset", assetId: asset.assetId },
            state: "cleared",
          }
        : assetAction(asset).draft,
    );
  };

  let hostButton = $state<HTMLButtonElement | undefined>(undefined);
  let clearButton = $state<HTMLButtonElement | undefined>(undefined);
  /* Clear label worked, so its button goes: the focus it holds moves to the host's other
     control before that, while it still has it. */
  $effect.pre(() => {
    if (hostLabelled) return;
    untrack(() => {
      if (clearButton !== undefined && document.activeElement === clearButton)
        hostButton?.focus();
    });
  });

  /** The whole target's tiles: the row's four numbers, own and inside. */
  let tiles = $derived(
    [
      ["Assets", node.whole.assets, node.whole.assetsBelow],
      [
        "Open questions",
        counts?.openQuestions ?? 0,
        counts?.openQuestionsBelow ?? 0,
      ],
      ["Positives", counts?.positives ?? 0, counts?.positivesBelow ?? 0],
      ["Unfinished intents", counts?.intents ?? 0, counts?.intentsBelow ?? 0],
    ].map(([label, own, total]) => ({
      label: String(label),
      own: Number(own),
      inside: Number(total) - Number(own),
    })),
  );

  /** An observation linked as tested and as used is two lines. */
  const linkKey = (ref: AssetObservationView): string =>
    `${ref.observationId}:${ref.relation}`;
</script>

{#snippet sectionHead(title: string, count: number | undefined)}
  <div class="section-head">
    <h3>{title}</h3>
    {#if count !== undefined}<span class="count">{count}</span>{/if}
  </div>
{/snippet}

{#snippet outcomePill(
  outcome: ObservationOutcome,
  inconclusiveReason: InconclusiveReason | null,
)}
  {#if outcome === "positive"}
    <span class="pill success"
      ><span class="glyph" aria-hidden="true">+</span>claim held</span
    >
  {:else if outcome === "negative"}
    <span class="pill info"
      ><span class="glyph" aria-hidden="true">−</span>claim refuted</span
    >
  {:else if inconclusiveReason === null}
    <span class="pill"
      ><span class="glyph" aria-hidden="true">?</span>inconclusive</span
    >
  {:else}
    <span class="pill" title={INCONCLUSIVE_REASON_MEANINGS[inconclusiveReason]}
      ><span class="glyph" aria-hidden="true">?</span>inconclusive · {INCONCLUSIVE_REASON_LABELS[
        inconclusiveReason
      ]}</span
    >
  {/if}
{/snippet}

{#snippet pending()}
  {#if recordsState === "failed"}
    <p class="empty failed">{recordsDetail}</p>
  {:else}
    <p class="empty">Reading…</p>
  {/if}
{/snippet}

<aside class="sheet" aria-label="Node detail">
  <div class="inner">
    <nav class="crumbs" aria-label="Where this node is">
      <ol>
        {#each ancestors as each (each.nodeId)}
          <li>
            <button
              type="button"
              class="crumb"
              onclick={() => onselect(each.path)}>{crumbOf(each)}</button
            >{" "}<span class="sep" aria-hidden="true">/</span>
          </li>
        {/each}
        <li>
          <span class="crumb current" aria-current="page">{crumbOf(node)}</span>
        </li>
      </ol>
    </nav>

    <div class="title-row">
      <SurfaceBadge {node} />
      <h2>{node.name}</h2>
      <span class="grow"></span>
      <CopyButton text={link} label="Copy link to this node" glyph="link" />
      <button
        type="button"
        class="close"
        aria-label="Close detail"
        title="Close (Esc)"
        onclick={onclose}
      >
        <IconClose width="12" height="12" aria-hidden="true" />
      </button>
    </div>

    <div class="path">
      <code>{node.path}</code>
      <CopyButton text={node.path} label="Copy path" />
    </div>

    <section aria-label="Scope">
      {@render sectionHead("Scope", undefined)}
      {#if node.scope === undefined}
        <p class="empty">This target's scope could not be read.</p>
      {:else}
        <div class="scope-line">
          <span class={["pill", "scope-chip", node.scope]}
            >{SCOPE_CHIP_LABELS[node.scope]}</span
          >
          {#if reason !== undefined}
            <span class="why"
              >{#if reason.from.nodeId !== node.nodeId}<span class="from"
                  >as {crumbOf(reason.from)}:</span
                >{" "}{/if}{reason.text}</span
            >
          {/if}
        </div>
        {#if hostControl !== undefined}
          <div class="scope-actions">
            <button
              type="button"
              class="act"
              aria-disabled={scopeBusy}
              bind:this={hostButton}
              onclick={() => onlabel(hostControl.draft)}
              >{hostControl.label} host</button
            >
            <span class="reach">{HOST_LABEL_REACH}</span>
            {#if hostLabelled}
              <button
                type="button"
                class="act quiet"
                aria-disabled={scopeBusy}
                bind:this={clearButton}
                onclick={() =>
                  onlabel({
                    subject: hostControl.draft.subject,
                    state: "cleared",
                  })}>Clear label</button
              >
            {/if}
          </div>
        {/if}
      {/if}
      {#if scopeRefusal !== ""}
        <p
          class={["refusal", scopeRefusalContradiction && "contradiction"]}
          role="alert"
        >
          {scopeRefusal}
        </p>
      {/if}
    </section>

    {#each node.templates as template (template.path)}
      <section
        class="segments"
        aria-label={`Path segments of ${template.name}`}
      >
        {@render sectionHead("Path segments", template.members.length)}
        <p class="empty"><code>{template.name}</code> stands for these.</p>
        <ul class="segment-list scroll-list">
          {#each template.members as member (member.segment)}
            <li>
              <span class="segment" title={member.segment}
                >{member.segment}</span
              >
              <span class="reach">{assetsText(member.assets)}</span>
              <button
                type="button"
                class="act"
                aria-disabled={splitting}
                aria-label={`Take ${member.segment} out of ${template.name}`}
                onclick={() => {
                  if (!splitting) ontakeout(template, member.segment);
                }}>Take out</button
              >
            </li>
          {/each}
        </ul>
      </section>
    {/each}
    {#if splitRefusal !== ""}
      <p class="refusal" role="alert">{splitRefusal}</p>
    {/if}

    <section class="assets" aria-label="Assets">
      {@render sectionHead(
        "Assets",
        assetsKnown ? node.assets.length : undefined,
      )}
      {#if !assetsKnown}
        <p class="empty">The assets couldn't be read.</p>
      {:else if node.assets.length === 0}
        <p class="empty">No asset is recorded on this node itself.</p>
      {:else}
        <ul class="cards scroll-list asset-list">
          {#each node.assets as asset (asset.assetId)}
            {@const observed = observedText(asset)}
            {@const labelled = asset.scope.by._tag === "assetLabel"}
            {@const unlisted = unlistedText(asset)}
            <li class="card">
              <span class="asset-name" title={asset.identity}
                >{assetLabel(asset)}</span
              >
              <!-- Where it came from: the attempt that found it or the page it was read
                   off, and how often it was seen. -->
              <!-- Each part carries its own separator, so a line that wraps (a long
                   source page) never ends on a dot; one that starts a line is clipped. -->
              <div class="meta parts">
                <span class="part"><span>{asset.kind}</span></span>{" "}<span
                  class="part"
                  ><span class="dot" aria-hidden="true">·</span>{" "}<span
                    class="mono">{foundBy(asset)}</span
                  ></span
                >{" "}<span class="part"
                  ><span class="dot" aria-hidden="true">·</span>{" "}<span
                    class={["mono", notYetSeen(asset) && "not-seen"]}
                    >{sightingsText(asset)}</span
                  ></span
                >{#if observed !== ""}{" "}<span class="part"
                    ><span class="dot" aria-hidden="true">·</span>{" "}<span
                      >{observed}</span
                    ></span
                  >{/if}
              </div>
              <!-- An asset its own label decided says so, with what that beat; any other
                   inherits its host, and the control here reaches this asset alone. One
                   button for both, so the focus stays on it when the label lands. -->
              <div class="scope-actions">
                {#if labelled}
                  <span class={["pill", "scope-chip", chipOf(asset.scope)]}
                    >{SCOPE_CHIP_LABELS[chipOf(asset.scope)]}</span
                  >
                {/if}
                <span class="why"
                  >{labelled
                    ? describeScopeState(asset.scope)
                    : "inherits host"}</span
                >
                <button
                  type="button"
                  class={["act", labelled && "quiet"]}
                  aria-disabled={scopeBusy}
                  onclick={() => labelAsset(asset)}
                  >{labelled
                    ? "Clear label"
                    : `${assetAction(asset).label} this asset`}</button
                >
                {#if !labelled}<span class="reach">{ASSET_LABEL_REACH}</span
                  >{/if}
              </div>
              {#if asset.observations.length > 0}
                <!-- The observations linked to it, newest first: how each relates to the
                     asset, how it came out, its claim, and what the worker saw. -->
                <ul class="linked" aria-label="Linked observations">
                  {#each asset.observations as ref (linkKey(ref))}
                    <li>
                      <span class="pill relation">{ref.relation}</span>
                      {@render outcomePill(
                        ref.outcome,
                        ref.inconclusiveReason ?? null,
                      )}
                      <a
                        class="claim"
                        href={observationHref(ref.observationId)}
                        title={ref.testedClaim}
                        onclick={(event) =>
                          onobservation(ref.observationId, event)}
                        >{ref.testedClaim}</a
                      >
                      <!-- On its own line: the claim is cut to fit. -->
                      {#if ref.workerRefused === true}<span class="result"
                          >{WORKER_REFUSED}</span
                        >{/if}
                      {#if ref.relation === "tested" && ref.resultLine !== null}
                        <span class="result" title={ref.resultLine}
                          >{ref.resultLine}</span
                        >
                      {/if}
                    </li>
                  {/each}
                </ul>
              {/if}
              {#if unlisted !== ""}<p class="unlisted">{unlisted}</p>{/if}
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    {#if wholeTarget}
      <!-- The row's figures: the node's own, and how many more are inside it. -->
      <div class="tiles">
        {#each tiles as tile (tile.label)}
          <div class="tile">
            <span class="tile-label">{tile.label}</span>
            <span class="tile-figures"
              ><span class="tile-number">{tile.own}</span>{" "}<span
                class="tile-below">+{tile.inside} inside</span
              ></span
            >
          </div>
        {/each}
      </div>
    {:else}
      <section aria-label="Questions">
        {@render sectionHead(
          "Questions",
          records === undefined ? undefined : questions.length,
        )}
        {#if records === undefined}
          {@render pending()}
        {:else if questions.length === 0}
          <p class="empty">No open questions on this node.</p>
        {:else}
          <ul class="cards">
            {#each questions as question (question.address)}
              <li class="card">
                <div class="lead">
                  <span class="pill warning"
                    ><span class="glyph" aria-hidden="true">?</span>open</span
                  >
                  <span class="text">{question.text}</span>
                </div>
                <div class="meta">
                  <span class="mono">{question.address}</span>{" "}<span
                    class="dot"
                    aria-hidden="true">·</span
                  >{" "}<span>{question.goalTitle}</span>
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section aria-label="Intents">
        {@render sectionHead(
          "Intents",
          records === undefined ? undefined : intents.length,
        )}
        {#if records === undefined}
          {@render pending()}
        {:else if intents.length === 0}
          <p class="empty">No unfinished intents on this node.</p>
        {:else}
          <ul class="cards">
            {#each intents as intent (intent.intentId)}
              <li class="card">
                <div class="lead">
                  {#if intent.status === "claimed"}
                    <span class="pill"
                      ><span class="glyph" aria-hidden="true">▸</span
                      >running</span
                    >
                  {:else if intent.status === "proposed"}
                    <span class="pill dashed">proposed</span>
                  {:else}
                    <span class="pill">open</span>
                  {/if}
                  <span class="text">{intent.text}</span>
                </div>
                <div class="meta">
                  <span>{INTENT_KIND_LABELS[intent.kind].toLowerCase()}</span
                  >{" "}<span class="dot" aria-hidden="true">·</span>{" "}<span
                    >{intent.goalTitle}</span
                  >
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section class="observations" aria-label="Observations">
        {@render sectionHead(
          "Observations",
          records === undefined ? undefined : observations.length,
        )}
        {#if records === undefined}
          {@render pending()}
        {:else if observations.length === 0}
          <p class="empty">Nothing recorded on this node yet.</p>
        {:else}
          <ul class="cards scroll-list">
            {#each observations as observation (observation.observationId)}
              <li class="card">
                <div class="lead">
                  {@render outcomePill(
                    observation.outcome,
                    observation.inconclusiveReason,
                  )}
                  <span class="text">{observation.claim}</span>
                </div>
                {#if observation.workerRefused === true}<div class="meta">
                    {WORKER_REFUSED}
                  </div>{/if}
                <div class="meta">
                  {#each observation.requestIds as id (id)}<span
                      class="mono request">#{id}</span
                    >{" "}{/each}{#if observation.requestIds.length > 0}<span
                      class="dot"
                      aria-hidden="true">·</span
                    >{" "}{/if}<span
                    >{agoText(observation.recordedAt, now)}</span
                  >{" "}<span class="dot" aria-hidden="true">·</span>{" "}<span
                    >{observation.goalTitle}</span
                  >
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    {/if}

    <section aria-label="Constraints">
      {@render sectionHead("Constraints", constraints.length)}
      {#if constraints.length === 0}
        <p class="empty">None.</p>
      {:else}
        <ul class="constraints">
          {#each constraints as constraint (constraint.id)}
            <li>
              {#if constraint.status === "approved"}
                <span class="pill">approved</span>
              {:else}
                <span class="pill warning dashed">awaiting your review</span>
              {/if}
              <span>{constraint.rule}</span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    {#if wholeTarget}
      <div class="per-goal">
        <p>
          Questions, intents and observations are listed one goal at a time.
          Pick a goal to see them here.
        </p>
        <button type="button" class="pick" onclick={onpickgoal}>
          <IconGoal width="12" height="12" aria-hidden="true" />Pick a goal
        </button>
      </div>
    {/if}
  </div>
</aside>

<style>
  .sheet {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 5;
    display: flex;
    flex-direction: column;
    width: 480px;
    max-width: 100%;
    overflow: hidden;
    background: var(--bg-base);
    box-shadow: var(--shadow-sheet);
    animation: slide-in var(--dur-panel) var(--ease-panel);
  }
  @media (max-width: 999px) {
    .sheet {
      max-width: 92%;
    }
  }
  @keyframes slide-in {
    from {
      transform: translateX(100%);
    }
  }
  /*
   * S4: the sheet does not scroll as a whole. The observation list takes what height is
   * left and scrolls inside itself; everything around it stays put. Only when the sections
   * around it leave it no room does the sheet's body scroll, so nothing is ever cut off.
   */
  .inner {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 16px;
    min-height: 0;
    padding: 16px 18px;
    overflow-y: auto;
  }
  .inner > :global(*) {
    flex: none;
  }
  .inner > section.observations {
    flex: 0 1 auto;
    min-height: 0;
  }
  /* With a list to show it keeps room for one card: the body scrolls before the sections
     lie over each other. */
  .inner > section.observations:has(.scroll-list) {
    min-height: 128px;
  }
  /* With none it is two short lines that must not shrink under the next section. */
  .inner > section.observations:not(:has(.scroll-list)) {
    flex: none;
  }
  /* A template can hold dozens of assets, each with up to ten observations: the first
     card shows with some of its own, the rest scroll. */
  .asset-list {
    max-height: 280px;
  }
  .segment-list {
    display: flex;
    flex-direction: column;
    max-height: 200px;
    margin: 0;
    padding: 0;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    list-style: none;
  }
  .segment-list li {
    display: flex;
    flex: none;
    align-items: center;
    gap: 10px;
    padding: 6px 8px 6px 12px;
  }
  .segment-list li + li {
    border-top: 1px solid var(--border-muted);
  }
  .segment {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: var(--text-base);
    font: 400 13px/18px var(--font-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .segments code {
    font: 400 12px/18px var(--font-mono);
  }
  .scope-line,
  .scope-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    min-width: 0;
  }
  .why {
    flex: 1 1 200px;
    min-width: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-mono);
    overflow-wrap: anywhere;
  }
  .scope-actions .why {
    flex: 0 1 auto;
  }
  .from {
    color: var(--text-base);
  }
  .reach {
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  /* The three scope states as three shapes, never a colour: filled, outlined, dashed. */
  .scope-chip.in {
    border-color: var(--text-base);
    background: var(--text-base);
    color: var(--bg-base);
  }
  .scope-chip.out {
    color: var(--text-base);
  }
  .scope-chip.uncovered,
  .scope-chip.mixed {
    border-style: dashed;
  }
  .act {
    flex: none;
    height: 24px;
    padding: 0 9px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .act.quiet {
    border-color: transparent;
    color: var(--text-muted);
  }
  .act:hover:not([aria-disabled="true"]) {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
  .act[aria-disabled="true"] {
    color: var(--text-faint);
    cursor: default;
  }
  .asset-name {
    color: var(--text-base);
    font: 500 13px/18px var(--font-mono);
    overflow-wrap: anywhere;
  }
  .not-seen {
    font-style: italic;
  }
  .linked {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 4px 0 0;
    padding: 8px 0 0;
    border-top: 1px solid var(--border-muted);
    list-style: none;
  }
  .linked li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    min-width: 0;
  }
  /* The claim and the worker's line, each on its own line and cut to fit: the
     observation's page has them whole. */
  .linked .claim,
  .linked .result {
    display: -webkit-box;
    flex: 1 0 100%;
    min-width: 0;
    overflow: hidden;
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }
  .linked .claim {
    color: var(--text-base);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  .linked .claim:hover {
    text-decoration-color: currentColor;
  }
  .linked .result {
    color: var(--text-muted);
    -webkit-line-clamp: 1;
    line-clamp: 1;
  }
  .unlisted {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .refusal {
    margin: 0;
    padding: 8px 10px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
  }
  .refusal.contradiction {
    border-color: var(--state-border-danger);
    background: var(--state-bg-danger);
    color: var(--state-fg-danger);
  }
  .scroll-list {
    min-height: 56px;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .crumbs {
    position: relative;
    overflow-x: auto;
    scrollbar-width: none;
    mask-image: linear-gradient(to left, transparent, #000 28px);
  }
  .crumbs ol {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    padding: 0 28px 0 0;
    list-style: none;
    white-space: nowrap;
  }
  .crumbs li {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .crumb {
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-mono);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
    cursor: pointer;
    white-space: nowrap;
  }
  .crumb:hover {
    color: var(--text-base);
  }
  .crumb.current {
    color: var(--text-base);
    font-weight: 500;
    text-decoration: none;
    cursor: default;
  }
  .sep {
    color: var(--text-faint);
    font: 400 12px/18px var(--font-mono);
  }
  .title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  h2 {
    margin: 0;
    min-width: 0;
    overflow: hidden;
    font: 600 16px/22px var(--font-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .grow {
    flex: 1;
  }
  .title-row :global(.copy) {
    width: 26px;
    height: 26px;
  }
  .close {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .close:hover {
    background: var(--overlay-hover);
    color: var(--icon-base);
  }
  .close:focus-visible,
  .crumb:focus-visible,
  .act:focus-visible,
  .claim:focus-visible,
  .pick:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .path {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 6px 6px 6px 10px;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    background: var(--bg-deep);
  }
  .path code {
    flex: 1;
    min-width: 0;
    color: var(--text-base);
    font: 400 12px/18px var(--font-mono);
    overflow-wrap: anywhere;
  }
  section {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .section-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  h3 {
    margin: 0;
    color: var(--text-muted);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .count {
    color: var(--text-muted);
    font: 500 11px/16px var(--font-mono);
  }
  .empty {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .empty.failed {
    color: var(--state-fg-danger);
  }
  .cards,
  .constraints {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-layer-01);
  }
  .lead {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 8px;
  }
  .text {
    flex: 1;
    min-width: 160px;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    text-wrap: pretty;
  }
  .pill {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 4px;
    height: 20px;
    padding: 0 7px;
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    background: transparent;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .pill.dashed {
    border-style: dashed;
  }
  .pill.warning {
    border-color: var(--state-border-warning);
    color: var(--state-fg-warning);
  }
  .pill.success {
    border-color: var(--state-border-success);
    color: var(--state-fg-success);
  }
  .pill.info {
    border-color: var(--state-border-info);
    color: var(--state-fg-info);
  }
  .glyph {
    font: 600 11px/1 var(--font-mono);
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .mono {
    font: 500 12px/16px var(--font-mono);
  }
  .request {
    color: var(--text-base);
  }
  .dot {
    color: var(--text-faint);
  }
  /* An asset's provenance: the separator travels with the part after it. The row is
     pulled left by one separator's width and clipped there, which hides the separator of
     a part that starts a line. */
  .meta.parts {
    gap: 2px 0;
    margin-left: -14px;
    clip-path: inset(0 0 0 14px);
  }
  .part {
    display: inline-flex;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .part:first-child {
    padding-left: 14px;
  }
  .part .dot {
    flex: none;
    width: 14px;
    text-align: center;
  }
  .constraints li {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
  }
  .tiles {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .tile {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-layer-01);
  }
  .tile-label {
    color: var(--text-muted);
    font: 600 10px/14px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .tile-figures {
    display: flex;
    align-items: baseline;
    gap: 6px;
  }
  .tile-number {
    color: var(--text-base);
    font: 600 20px/28px var(--font-mono);
  }
  .tile-below {
    color: var(--text-muted);
    font: 400 11px/16px var(--font-mono);
  }
  .per-goal {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
    padding: 12px 14px;
    border: 1px dashed var(--border-strong);
    border-radius: 8px;
  }
  .per-goal p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .pick {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 10px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .pick:hover {
    background: var(--overlay-hover);
  }
</style>
