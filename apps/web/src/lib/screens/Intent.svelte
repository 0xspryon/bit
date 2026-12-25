<script lang="ts">
  /**
   * One intent on its own page (A20, round intentpage): `/t/<id>/goals/<goal>/intents/<i>`,
   * from the table row's "Open as page". What the row unfolds, in the row's parts, laid out
   * for the width: the question with its status and what can be done; what waits for you; the
   * attempts, markers, observations and what it builds on in the wide column; what it is, its
   * workers and its history beside them, or after them when the page is narrow.
   *
   * The row's own list of intents is what it reads, so a live record moves it the same way.
   * The way back is the title bar's Intents crumb, to the tab as it was left. The goal's
   * screen keys it by intent: what is folded or typed for one is never another's.
   */
  import { isWithdrawal } from "@bit/contracts";
  import { tick, untrack } from "svelte";

  import type { App } from "../app.svelte";
  import Button from "../components/Button.svelte";
  import IntentActionIcon from "../components/IntentActionIcon.svelte";
  import IntentAsides from "../components/IntentAsides.svelte";
  import IntentAttempts from "../components/IntentAttempts.svelte";
  import IntentBuiltOn from "../components/IntentBuiltOn.svelte";
  import IntentCited from "../components/IntentCited.svelte";
  import IntentDialogs from "../components/IntentDialogs.svelte";
  import IntentHistory from "../components/IntentHistory.svelte";
  import IntentMarkers from "../components/IntentMarkers.svelte";
  import IntentObservationRows from "../components/IntentObservationRows.svelte";
  import IntentRunOrder from "../components/IntentRunOrder.svelte";
  import IntentStateBox from "../components/IntentStateBox.svelte";
  import IntentStatusMark from "../components/IntentStatusMark.svelte";
  import IntentWaiting from "../components/IntentWaiting.svelte";
  import IntentWhatItIs from "../components/IntentWhatItIs.svelte";
  import IntentWorkers from "../components/IntentWorkers.svelte";
  import RecordSection from "../components/RecordSection.svelte";
  import {
    intentKindChip,
    intentKindOf,
    intentKindStatusLabel,
    intentNotConfirmed,
    outcomeSentence,
    sideQuestMark,
  } from "../goalFormat";
  import {
    actOnIntent,
    focusAfterStop,
    intentActs,
    readObservationsOf,
  } from "../intentActs.svelte";
  import { holderOf, markersFrom } from "../intentText";
  import { ticking } from "../ticking.svelte";

  let { app }: { app: App } = $props();

  /** How this page was left for something it links to: Back finds it so. */
  const left = untrack(() => {
    const kept = app.intentPagesLeft.get(app.intentPageId) ?? {
      scroll: 0,
      folds: {},
      whole: false,
      focus: "",
    };
    app.intentPagesLeft.set(app.intentPageId, kept);
    return kept;
  });
  let folds = $state<Record<string, boolean>>({ ...left.folds });

  let intent = $derived(
    app.intents.find((each) => each.intentId === app.intentPageId),
  );
  let missing = $derived(intent === undefined && app.intentsRead);
  let failed = $derived(
    intent === undefined && !missing && app.intentsState === "failed",
  );

  readObservationsOf(
    () => app,
    () => intent,
  );
  const clock = ticking(
    () =>
      intent?.attemptList.some((attempt) => attempt.status === "running") ===
        true || intent?.parked !== undefined,
  );

  let acts = $derived(intent === undefined ? [] : intentActs(app, intent));
  let holder = $derived(
    intent === undefined ? undefined : holderOf(intent, clock.now),
  );
  let outcome = $derived(intent === undefined ? null : outcomeSentence(intent));
  let sideQuest = $derived(
    intent === undefined ? undefined : sideQuestMark(intent),
  );
  let observations = $derived(
    app.goalObservations.filter((each) => each.intentId === intent?.intentId),
  );
  /** How many its attempts say they recorded: the rows may still be on their way. */
  let recorded = $derived(
    (intent?.attemptList ?? []).reduce(
      (sum, attempt) => sum + attempt.observationCount,
      0,
    ),
  );
  let observationsFailed = $derived(app.goalObservationsState === "failed");
  /** Closed or rejected without a run to come, its workers are not said (A9 H4c, H4d2). */
  let workersShown = $derived(
    intent !== undefined &&
      intent.status !== "closed_by_planner" &&
      intent.status !== "rejected",
  );
  let markersNote = $derived.by(() => {
    if (intent === undefined) return "";
    const from = markersFrom(intent);
    return `declared before testing${from === undefined ? "" : ` · results from attempt ${String(from)}`}`;
  });

  /**
   * A planner's question carries its whole plan: a thousand characters and more. Past a few
   * lines it is set smaller and cut, so that what waits for you is on the first screen.
   */
  const LONG_QUESTION = 300;
  let long = $derived((intent?.question.length ?? 0) > LONG_QUESTION);
  let whole = $state(left.whole);
  /** Whether the cut leaves anything out at this width. */
  let past = $state(false);
  const measured = (node: HTMLElement) => {
    const check = (): void => {
      past = node.scrollHeight > node.clientHeight + 1;
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(node);
    return () => observer.disconnect();
  };

  let root = $state<HTMLElement | undefined>(undefined);
  /** The first thing that can be done now, else the question: never the page. */
  const focusTop = (preventScroll = false): void =>
    (
      root?.querySelector<HTMLElement>(
        ".actions button:not(:disabled):not([aria-disabled])",
      ) ?? root?.querySelector<HTMLElement>("h1")
    )?.focus({ preventScroll });
  let scroller = $state<HTMLElement | undefined>(undefined);
  /** What last had focus on the page, to know when it is gone. */
  let last: Element | null = null;
  $effect(() => {
    left.folds = { ...folds };
    left.whole = whole;
  });
  const focusIn = (event: FocusEvent): void => {
    if (!(event.target instanceof Element)) return;
    last = event.target;
    const href = last.closest("a[href]")?.getAttribute("href");
    const attempt = last
      .closest("[data-attempt]")
      ?.getAttribute("data-attempt");
    left.focus =
      href !== undefined && href !== null
        ? `a[href="${CSS.escape(href)}"]`
        : attempt !== undefined && attempt !== null
          ? `li[data-attempt="${CSS.escape(attempt)}"]`
          : "";
  };
  const focusNowhere = (): boolean =>
    document.activeElement === null || document.activeElement === document.body;

  /**
   * The browser's Back: the scroll and focus the page was left with, once what it shows is
   * read. An attempt whose transcript was left by the page's own way takes focus instead.
   */
  const back = { scroll: left.scroll, focus: left.focus };
  let settled = false;
  $effect(() => {
    if (settled || intent === undefined) return;
    if (recorded > 0 && observations.length === 0 && !observationsFailed)
      return;
    settled = true;
    void tick().then(() => {
      if (scroller !== undefined && back.scroll > 0 && scroller.scrollTop === 0)
        scroller.scrollTop = back.scroll;
      if (back.focus !== "" && app.attemptFocus === null && focusNowhere())
        root
          ?.querySelector<HTMLElement>(back.focus)
          ?.focus({ preventScroll: true });
    });
  });

  /** A control that went with what it did (Reject, Dismiss) hands focus on, not to the page. */
  $effect(() => {
    void intent;
    if (app.intentDialog !== null) return;
    void tick().then(() => {
      if (last === null || last.isConnected || !focusNowhere()) return;
      last = null;
      focusTop(true);
    });
  });
  focusAfterStop(
    () => app,
    () => ({
      attempts: root ?? null,
      fallback:
        root?.querySelector<HTMLElement>(".actions button") ??
        root?.querySelector<HTMLElement>("h1"),
    }),
  );
</script>

{#snippet bone(width: string, height = 14)}
  <div class="bone" style:width style:height="{height}px"></div>
{/snippet}

<div class="page" bind:this={root} onfocusin={focusIn}>
  <div
    class="scroll"
    bind:this={scroller}
    onscroll={() => (left.scroll = scroller?.scrollTop ?? 0)}
  >
    {#if intent !== undefined}
      {@const kind = intentKindOf(intent)}
      {@const chip = intentKindChip(intent)}
      <header>
        <div class="inner">
          <div class="status-line">
            <IntentStatusMark
              status={intent.status}
              words={intentKindStatusLabel(intent)}
              notConfirmed={intentNotConfirmed(intent)}
              parked={intent.parked !== undefined}
            />
            {#if chip !== undefined}
              <span class="kind-chip" data-kind={kind}>{chip}</span>
            {/if}
            {#if sideQuest !== undefined}
              <span
                class="kind-chip side-quest"
                data-side-quest
                title="Proposed by the planner as outside this goal's objective: {sideQuest.why}"
                >side-quest</span
              >
            {/if}
            {#if holder !== undefined}
              <span
                class="holder"
                data-parked-holder={holder.parked || undefined}
                >· {holder.words}</span
              >
            {/if}
            <IntentAsides {app} {intent} page />
          </div>
          <div class="asked">
            {#if kind === "finding"}<p class="label">Claim to confirm</p>{/if}
            <h1
              id="intent-question"
              tabindex="-1"
              class={{ long, cut: long && !whole }}
              {@attach long && !whole ? measured : undefined}
            >
              {intent.question}
            </h1>
            {#if long && (past || whole)}
              <button
                type="button"
                class="all"
                aria-expanded={whole}
                aria-controls="intent-question"
                onclick={() => (whole = !whole)}
                >{whole ? "Show less" : "Show the whole question"}</button
              >
            {/if}
            {#if outcome !== null}<p class="outcome" data-outcome>
                {outcome}
              </p>{/if}
            {#if intent.runsNext !== undefined && app.intentRunOrder !== undefined}
              <!-- Why it is next, or not yet (round intentorder). -->
              <IntentRunOrder order={app.intentRunOrder} />
            {/if}
          </div>
          {#if acts.length > 0}
            <div class="actions" role="group" aria-label="Intent actions">
              {#each acts as act (`${act.id}:${String(act.disabled)}`)}
                <Button
                  variant={act.id === "approve" ? "primary" : "outline"}
                  size="sm"
                  title={act.title}
                  unavailable={act.disabled === true ? act.hint : undefined}
                  onclick={() =>
                    void actOnIntent(app, intent, act.id, () => focusTop())}
                >
                  {#if act.id === "reopen" || act.id === "approve"}
                    <IntentActionIcon action={act.id} />
                  {/if}
                  {act.label}
                </Button>
              {/each}
            </div>
          {/if}
        </div>
      </header>

      <div class="body">
        <div class="needs">
          {#if app.intentsState === "failed"}
            <p class="error" role="alert">{app.intentsDetail}</p>
          {/if}
          {#if app.intentMoveDetailId === intent.intentId && app.intentMoveDetail !== ""}
            <p class="error" role="alert" data-move-detail>
              {app.intentMoveDetail}
            </p>
          {/if}
          {#if app.runFallback !== null && app.runFallback.intentId === intent.intentId}
            <p class="fallback" role="status">
              The intent suggested <strong>{app.runFallback.requested}</strong>,
              which could not be used ({app.runFallback.reason}). The run is on
              <strong>{app.runFallback.ranOn}</strong> instead.
            </p>
          {/if}
          <IntentStateBox {app} {intent} page />
          <IntentWaiting {app} {intent} page />
        </div>

        <div class="wide">
          {#if intent.status === "closed_by_planner" && (intent.closure?.attemptIds ?? []).length > 0}
            <RecordSection
              title="Cited attempts"
              count={intent.closure?.attemptIds.length}
              note={intent.closure !== null && isWithdrawal(intent.closure)
                ? undefined
                : "and the conditions they tested"}
              data-part="cited"
            >
              <IntentCited {app} {intent} now={clock.now} page />
            </RecordSection>
          {/if}
          <RecordSection
            title="Attempts"
            count={intent.attemptList.length}
            note={intent.attemptList.length > 1 ? "newest first" : undefined}
            data-part="attempts"
          >
            {#if intent.attemptList.length === 0}
              <p class="none">No attempts yet.</p>
            {:else}
              <IntentAttempts {app} {intent} now={clock.now} page bind:folds />
            {/if}
          </RecordSection>
          {#if (intent.markers ?? []).length > 0}
            <RecordSection
              title="Markers"
              count={intent.markers?.length}
              note={markersNote}
              data-part="markers"
            >
              <IntentMarkers {intent} page />
            </RecordSection>
          {/if}
          {#if observations.length > 0 || recorded > 0}
            <RecordSection
              title="Observations"
              count={Math.max(observations.length, recorded)}
              data-part="observations"
            >
              {#if observations.length > 0}
                <IntentObservationRows {app} {intent} rows={observations} />
              {:else if observationsFailed}
                <div class="retry">
                  <p role="alert">Its observations could not be read.</p>
                  <Button
                    size="sm"
                    variant="outline"
                    onclick={() =>
                      void app.loadGoalObservations(app.openGoalId)}
                    >Try again</Button
                  >
                </div>
              {:else}
                <p class="none" role="status">Reading its observations…</p>
              {/if}
            </RecordSection>
          {/if}
          {#if (intent.linkedIntents ?? []).length > 0}
            <RecordSection
              title="Built on"
              count={intent.linkedIntents?.length}
              note="the intents whose observations suggested the claim"
              data-part="built-on"
            >
              <IntentBuiltOn {app} {intent} />
            </RecordSection>
          {/if}
        </div>

        <aside aria-label="About this intent">
          <RecordSection title="What it is" data-part="what">
            <IntentWhatItIs {app} {intent} />
          </RecordSection>
          {#if workersShown}
            <RecordSection
              title="Workers"
              count={intent.chain.length}
              data-part="workers"
            >
              <div class="workers">
                <IntentWorkers {app} {intent} page />
              </div>
            </RecordSection>
          {/if}
          {#if intent.history.length > 0}
            <RecordSection
              title="History"
              count={intent.history.length}
              note={intent.history.length > 1 ? "newest first" : undefined}
              data-part="history"
            >
              <IntentHistory {app} {intent} page />
            </RecordSection>
          {/if}
        </aside>
      </div>
    {:else if missing}
      <section class="gone" data-part="missing">
        <h2>No such intent</h2>
        <p>
          This goal has no intent with that id. The link may be cut short, or
          point to another goal.
        </p>
        <Button size="sm" onclick={() => app.backToIntents()}
          >Back to Intents</Button
        >
      </section>
    {:else if failed}
      <section class="gone" data-part="failed">
        <p role="alert">{app.intentsDetail}</p>
        <Button size="sm" onclick={() => void app.loadIntents(app.openGoalId)}
          >Try again</Button
        >
      </section>
    {:else}
      <header>
        <div class="inner bones" aria-hidden="true">
          {@render bone("180px", 20)}
          {@render bone("70%", 22)}
          {@render bone("52%", 22)}
        </div>
      </header>
      <div class="body" data-part="loading">
        <span class="visually-hidden" role="status">Reading the intent…</span>
        <div class="wide bones" aria-hidden="true">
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
      </div>
    {/if}
  </div>
</div>
<!-- Reject…, Suggest a worker…, Stop worker… and Resume…, as in the table. -->
<IntentDialogs {app} />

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
    max-width: 1180px;
  }
  header .inner:not(.bones) {
    display: grid;
    grid-template:
      "status actions" auto "asked asked" auto / minmax(0, 1fr)
      auto;
    gap: 10px 24px;
  }
  .status-line {
    display: flex;
    grid-area: status;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px 8px;
    min-width: 0;
    min-height: 30px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .status-line :global(.status) {
    font: 500 13px/20px var(--font-sans);
  }
  .kind-chip {
    flex: none;
    padding: 0 6px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    color: var(--text-muted);
    font: 500 11px/17px var(--font-sans);
  }
  .kind-chip.side-quest {
    border-style: dashed;
  }
  .holder {
    color: var(--text-faint);
  }
  .actions {
    display: flex;
    grid-area: actions;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-content: flex-start;
    gap: 8px;
  }
  .asked {
    display: flex;
    grid-area: asked;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .label {
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  h1 {
    max-width: 900px;
    margin: 0;
    color: var(--text-base);
    font: 600 22px/30px var(--font-sans);
    letter-spacing: -0.005em;
    text-wrap: pretty;
  }
  .page h1.long {
    font: 500 15px/24px var(--font-sans);
    letter-spacing: 0;
  }
  h1.cut {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 5;
    line-clamp: 5;
  }
  .all {
    align-self: flex-start;
    padding: 2px 0;
    border: 0;
    background: none;
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
    cursor: pointer;
  }
  .all:hover {
    text-decoration-color: currentColor;
  }
  .all:focus-visible {
    outline: 1px solid var(--border-focus);
    outline-offset: 2px;
  }
  h1:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
    border-radius: 4px;
  }
  .outcome {
    max-width: 860px;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
    text-wrap: pretty;
  }
  /* ── The record ──────────────────────────────────────────────────────── */
  .body {
    display: grid;
    grid-template: "needs needs" auto "wide aside" 1fr / minmax(0, 1fr) 340px;
    gap: 28px 48px;
    /* The header's 1180 px of content, whose padding is outside it. */
    max-width: calc(1180px + 2 * var(--side));
    padding: 24px var(--side) 48px;
  }
  .needs {
    display: flex;
    grid-area: needs;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }
  /* Nothing waits: no row of its own, and the gap under it goes too. */
  .needs:not(:has(> *)) {
    display: none;
  }
  .body:not(:has(> .needs > *)) {
    grid-template: "wide aside" 1fr / minmax(0, 1fr) 340px;
  }
  .wide,
  aside {
    display: flex;
    flex-direction: column;
    gap: 32px;
    min-width: 0;
    /* The shared parts lay themselves out for the column, not for the page. */
    container-type: inline-size;
  }
  .wide {
    grid-area: wide;
  }
  aside,
  .aside {
    grid-area: aside;
  }
  .workers {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .none {
    padding-top: 9px;
    border-top: 1px solid var(--border-muted);
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .retry {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .error {
    color: var(--state-fg-danger);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .fallback {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  /* The question first, then what can be done; the side column after the wide one. */
  @container (max-width: 959px) {
    header,
    .body {
      --side: 24px;
    }
    h1 {
      font: 600 20px/28px var(--font-sans);
    }
    header .inner:not(.bones) {
      grid-template: "status" auto "asked" auto "actions" auto / minmax(0, 1fr);
    }
    .actions {
      justify-content: flex-start;
    }
    .body,
    .body:not(:has(> .needs > *)) {
      grid-template: "needs" auto "wide" auto "aside" auto / minmax(0, 1fr);
      padding-top: 20px;
      padding-bottom: 40px;
    }
    .body:not(:has(> .needs > *)) {
      grid-template: "wide" auto "aside" auto / minmax(0, 1fr);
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
