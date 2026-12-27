<script lang="ts">
  /**
   * An intent's attempts, newest first (A9 H4b–H4g): the worker still to come, then each
   * attempt's line — its chip, worker and time, and Transcript or a ⋯ menu — with what it
   * carries under it ({@link AttemptNotes}). An attempt's conversation is its own page.
   *
   * **An attempt's own menu** (H4g): View transcript, Stop worker… on the running attempt,
   * and Resume with Worker N… on the latest stopped, uncertain or failed one of an open
   * intent. An attempt with nothing but its transcript to offer shows Transcript (H4b).
   *
   * On the intent's own page (`page`, A20) an attempt folds to its line and one sentence. The
   * newest is open. What was open stays open when a newer attempt starts: nothing folds under
   * the reader.
   */
  import { tick, untrack } from "svelte";

  import type { IntentAttemptView, IntentView } from "@bit/contracts";

  import { ATTEMPT_FOCUS_MS, type App } from "../app.svelte";
  import {
    attemptChip,
    durationText,
    pillParts,
    pillWords,
    resumableAttempt,
    resumeWorkerIndex,
    whenText,
  } from "../goalFormat";
  import {
    IconAngleRight,
    IconEllipsisH,
    IconExternal,
    IconFile,
    IconPlay,
    IconStop,
  } from "../icons";
  import { goalTakesActions, transcriptPlace } from "../intentActs.svelte";
  import {
    attemptInShort,
    attemptMore,
    carriesOn,
    nextWorker,
    plannedDefinition,
    reportChip,
    workerName,
  } from "../intentText";
  import { applyPlace, pathOf } from "../place";
  import { routedInApp } from "../placeLink";
  import AttemptChip from "./AttemptChip.svelte";
  import AttemptNotes from "./AttemptNotes.svelte";
  import MenuButton, { type MenuItem } from "./MenuButton.svelte";

  import { LEFT_UNCHECKED_TITLE, leftUnchecked } from "../triageWords";

  let {
    app,
    intent,
    now,
    page = false,
    folds = $bindable({}),
  }: {
    app: App;
    intent: IntentView;
    now: number;
    page?: boolean;
    /** The attempts folded or unfolded by hand, or kept as they were; else the newest is open. */
    folds?: Record<string, boolean>;
  } = $props();

  let list = $state<HTMLOListElement | undefined>(undefined);
  let newest = $derived(intent.attemptList.at(-1)?.attemptId ?? "");
  const isOpen = (attemptId: string): boolean =>
    folds[attemptId] ?? attemptId === newest;
  let wasNewest = "";
  $effect.pre(() => {
    const at = newest;
    untrack(() => {
      if (wasNewest !== "" && wasNewest !== at) folds[wasNewest] ??= true;
      wasNewest = at;
    });
  });

  /**
   * Focus on a just-started attempt once it is listed here (fix 1, L5): Resume in another
   * worker… and Start run take away the control that was pressed, and focus must land on
   * what it started rather than on the page. The same for an attempt whose transcript was
   * just left for the intent's page.
   */
  $effect(() => {
    const want = app.attemptFocus;
    if (want === null || want.intentId !== intent.intentId) return;
    if (Date.now() - want.at > ATTEMPT_FOCUS_MS) {
      app.attemptFocus = null;
      return;
    }
    if (!intent.attemptList.some((each) => each.attemptId === want.attemptId))
      return;
    untrack(() => (folds[want.attemptId] = true));
    void tick().then(() => {
      const node = list?.querySelector<HTMLElement>(
        `li[data-attempt="${CSS.escape(want.attemptId)}"]`,
      );
      if (node === null || node === undefined) return;
      node.focus();
      if (app.attemptFocus === want) app.attemptFocus = null;
    });
  });

  /** The attempt Resume in another worker… continues from (`resumableAttempt`). */
  let resumable = $derived(resumableAttempt(intent));
  let goalOpen = $derived(goalTakesActions(app));
  let goalRunning = $derived(app.openGoalView?.status === "running");
  let next = $derived(nextWorker(intent));
  let lastHandoff = $derived(
    intent.attemptList.at(-1)?.handoff?.state === "stored",
  );

  /** What an attempt's ⋯ menu offers (H4g), View transcript first. */
  const attemptMenu = (attempt: IntentAttemptView): readonly MenuItem[] => [
    ...(attempt.startRefusal === null
      ? [{ id: "transcript", label: "View transcript" }]
      : []),
    // A parked worker (findings loop F6c) is stopped as a running one is: it holds the
    // intent, and stopping it is how the intent is handed to another worker.
    ...((attempt.status === "running" || attempt.parked !== undefined) &&
    goalOpen
      ? [{ id: "stop", label: "Stop worker…" }]
      : []),
    ...(resumable?.attemptId === attempt.attemptId && goalRunning
      ? [
          {
            id: "resume",
            label: `Resume with Worker ${String(resumeWorkerIndex(intent, attempt) + 1)}…`,
            hint: "A new worker continues from where this attempt left off.",
          },
        ]
      : []),
  ];
  const pickAttempt = (attempt: IntentAttemptView, id: string): void => {
    const { attemptId } = attempt;
    const { intentId } = intent;
    if (id === "transcript")
      void applyPlace(app, transcriptPlace(app, attemptId, intentId));
    else if (id === "stop")
      app.openIntentDialog({ kind: "stop", intentId, attemptId });
    else if (id === "resume")
      app.openIntentDialog({ kind: "resume", intentId, attemptId });
  };
</script>

{#snippet checks(attempt: IntentAttemptView)}
  <!-- A positive of it nobody has checked (findings loop F4): the triager
       has it now, or it waits for the operator. -->
  {#if attempt.triageRunning === true}
    <span
      class="triage-chip"
      title="Its worker waits inside record_observation while the triager checks a positive"
      >Waiting for the triager</span
    >
  {:else if (attempt.triage ?? []).some((claim) => claim.status === "pending" && !leftUnchecked(claim))}
    <span
      class="triage-chip pending"
      title={(attempt.triage ?? []).some(
        (claim) => claim.status === "pending" && claim.subject === "result",
      )
        ? "The result this attempt ended with could not be checked: it holds the intent open"
        : "A positive of this attempt could not be checked: it holds the intent open"}
      >Triage pending</span
    >
  {:else if (attempt.triage ?? []).some(leftUnchecked)}
    <span class="triage-chip" title={LEFT_UNCHECKED_TITLE}>Unchecked</span>
  {/if}
  {#if reportChip(intent, attempt) !== undefined}
    <!-- Where its newest report stands while it runs (F6b-2, A9b K3b/K3c). A
         parked attempt's own chip already says who has the report (F6c). -->
    <span
      class={["triage-chip", reportChip(intent, attempt)?.tone]}
      data-report-chip>{reportChip(intent, attempt)?.label}</span
    >
  {/if}
{/snippet}

{#snippet actions(attempt: IntentAttemptView, menu: readonly MenuItem[])}
  {#if menu.length > 1}
    <MenuButton
      label="More actions for attempt {attempt.number}"
      title="More actions"
      triggerClass="attempt-menu"
      align="end"
      width={260}
      items={menu}
      onpick={(picked) => pickAttempt(attempt, picked)}
    >
      {#snippet trigger()}
        <IconEllipsisH width="14" height="14" />
      {/snippet}
      {#snippet icon(item)}
        {#if item.id === "transcript"}<IconFile
            width="11"
            height="11"
          />{:else if item.id === "stop"}<IconStop
            width="9"
            height="9"
          />{:else}<IconPlay width="9" height="9" />{/if}
      {/snippet}
    </MenuButton>
  {:else if menu.length === 1}
    <a
      class="transcript-link"
      href={pathOf(transcriptPlace(app, attempt.attemptId, intent.intentId))}
      aria-label="Transcript of attempt {attempt.number}"
      onclick={(event) => {
        if (!routedInApp(event)) return;
        event.preventDefault();
        pickAttempt(attempt, "transcript");
      }}>Transcript <IconExternal width="9" height="9" /></a
    >
  {/if}
{/snippet}

<ol class={["attempts", { page }]} bind:this={list}>
  {#if next !== undefined}
    <li class="attempt-row next-row">
      <span class="label mono">Next</span>
      <span class="chip-cell"><AttemptChip label="Queued" kind="queued" /></span
      >
      <span class="who"
        >Worker {next.index + 1}{" "}<span class="faint">·</span>{" "}<span
          class="mono faint">{pillWords(next.worker.pill, app.harnesses)}</span
        >{#if lastHandoff}<span class="faint">
            · continues from the handoff summary</span
          >{/if}</span
      >
      <span class="time"></span>
    </li>
  {/if}
  {#each [...intent.attemptList].reverse() as attempt (attempt.attemptId)}
    {@const chip = attemptChip(attempt)}
    {@const menu = attemptMenu(attempt)}
    {@const open = !page || isOpen(attempt.attemptId)}
    <li
      class={["attempt", attempt.status === "running" && "live"]}
      data-attempt={attempt.attemptId}
      tabindex="-1"
      aria-label="Attempt {attempt.number}"
    >
      {#if page}
        {@const parts = pillParts(attempt.pill, app.harnesses)}
        {@const more = attemptMore(intent, attempt, app.harnesses)}
        {@const short = attemptInShort(attempt)}
        <div class="head">
          <button
            type="button"
            class="fold"
            aria-expanded={open}
            aria-controls="attempt-{attempt.attemptId}"
            onclick={() => (folds[attempt.attemptId] = !open)}
          >
            <span class="chevron" aria-hidden="true"
              ><IconAngleRight width="11" height="11" /></span
            >
            <span class="label mono">Attempt {attempt.number}</span>
          </button>
          <span class="line">
            <AttemptChip
              label={chip.reason === undefined
                ? chip.label
                : `${chip.label} · ${chip.reason}`}
              kind={chip.kind}
            />
            {@render checks(attempt)}
            <span class="by"
              >{chip.lead === "" ? "" : `${chip.lead} · `}{workerName(attempt)}
              <span class="faint">·</span>
              <span class="mono faint" title={parts.modelId}
                >{parts.harness} · {parts.model}</span
              ></span
            >
          </span>
          <span class="time mono" title={whenText(attempt.startedAt)}
            >{durationText(attempt.startedAt, attempt.endedAt ?? now)}</span
          >
          {@render actions(attempt, menu)}
        </div>
        <div class="held" id="attempt-{attempt.attemptId}">
          {#if open}
            {#if more.length > 0}
              <p class="quiet" data-more>{more.join(" · ")}</p>
            {/if}
            <AttemptNotes {app} {intent} {attempt} {now} page />
          {:else if short !== ""}
            <p class="quiet short" data-short>{short}</p>
          {/if}
        </div>
      {:else}
        <div class="attempt-row line">
          <span class="label mono">Attempt {attempt.number}</span>
          <span class={["chip-cell", chip.kind === "parked" && "wide"]}
            ><AttemptChip label={chip.label} kind={chip.kind} /></span
          >
          <!-- Why its Inconclusive verdict is inconclusive (findings loop F1): its own
               cell beside the chip, cut only after the worker and pill have given way. -->
          {#if chip.reason !== undefined}
            <span class="why" title={chip.reason}>{chip.reason}</span>
          {/if}
          {@render checks(attempt)}
          <span
            class="who"
            title="{chip.lead === ''
              ? ''
              : `${chip.lead} · `}{attempt.chainIndex === null
              ? 'Worker'
              : `Worker ${String(attempt.chainIndex + 1)}`} · {pillWords(
              attempt.pill,
              app.harnesses,
            )}"
          >
            {#if chip.lead !== ""}{chip.lead}<span class="faint">{" · "}</span
              >{/if}{workerName(attempt)}{" "}<span class="faint">·</span>{" "}
            {#if attempt.definitionId !== "worker" || plannedDefinition(intent, attempt) !== undefined}
              <!-- The definition it ran as (slice 5b fix 1, M1), with the chain
                   worker's own when Resume ran it as another. -->
              <span class="mono definition-ran">{attempt.definitionId}</span>
              {#if plannedDefinition(intent, attempt) !== undefined}
                <span class="planned mono"
                  >planned: {plannedDefinition(intent, attempt)}</span
                >
              {/if}
              <span class="faint">·</span>
            {/if}
            <span class="mono faint"
              >{pillWords(attempt.pill, app.harnesses)}</span
            >
            {#if attempt.startedAutomatically === true}
              <span class="faint">· started automatically</span>
            {/if}
            {#if carriesOn(intent, attempt) !== ""}
              <span class="faint">· {carriesOn(intent, attempt)}</span>
            {/if}
          </span>
          <span class="time mono" title={whenText(attempt.startedAt)}
            >{durationText(attempt.startedAt, attempt.endedAt ?? now)}</span
          >
          {@render actions(attempt, menu)}
          {#if menu.length === 0}
            <span class="menu-gap"></span>
          {/if}
        </div>
        <AttemptNotes {app} {intent} {attempt} {now} />
      {/if}
    </li>
  {/each}
</ol>

<style>
  ol {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .faint {
    color: var(--text-faint);
  }
  .planned {
    overflow: hidden;
    color: var(--text-faint);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .definition-ran {
    color: var(--text-base);
  }
  /* Attempts: a 36px row each, what it carries indented under it (84px). */
  .attempt:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
    border-radius: 4px;
  }
  .attempt-row {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 36px;
    border-top: 1px solid var(--border-muted);
  }
  .label {
    flex: none;
    width: 72px;
    color: var(--text-muted);
    white-space: nowrap;
  }
  .live .label,
  .live .who {
    color: var(--text-base);
  }
  .chip-cell {
    display: inline-flex;
    flex: none;
    width: 150px;
    min-width: 0;
  }
  /* A parked worker's chip says who has its report (findings loop F6c): its words are
     longer than the column every other chip fits, so this one cell takes its own width
     and is never cut — the worker and pill beside it give way. */
  .chip-cell.wide {
    flex: none;
    width: auto;
  }
  /*
   * Why an Inconclusive attempt is inconclusive (findings loop F1). It shrinks, but its
   * basis is its own width where the worker cell's is zero: the worker and pill give way
   * first, and the reason is cut only once they are gone.
   */
  .why {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    color: var(--text-base);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .who {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .time {
    flex: none;
    width: 56px;
    color: var(--text-faint);
    font-size: 11px;
    text-align: right;
  }
  .menu-gap {
    flex: none;
    width: 28px;
  }
  .transcript-link {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 5px;
    color: var(--text-muted);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  .transcript-link:hover {
    color: var(--text-base);
  }
  .attempt :global(.attempt-menu) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    width: 28px;
    height: 28px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: none;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .attempt :global(.attempt-menu:hover),
  .attempt :global(.attempt-menu[aria-expanded="true"]) {
    border-color: var(--border-strong);
    background: var(--bg-layer-02);
  }
  /* A positive's triage, beside an attempt's chip and an observation's id (F4). */
  .triage-chip {
    flex: 0 0 auto;
    padding: 0 7px;
    border: 1px dashed var(--border-base);
    border-radius: 9px;
    color: var(--text-muted);
    font: 400 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .triage-chip.pending {
    border: 1px solid var(--state-border-warning);
    color: var(--state-fg-warning);
  }
  .triage-chip.valid {
    border-style: solid;
  }
  @container (max-width: 820px) {
    .attempt .why {
      display: none;
    }
    .attempt-row .label {
      width: 68px;
    }
    .chip-cell {
      width: 134px;
    }
    .chip-cell.wide {
      width: auto;
    }
    .attempt-row .time {
      width: 44px;
    }
  }

  /* ── On the intent's own page ─────────────────────────────────────────── */
  .page > li {
    padding: 11px 0;
    border-top: 1px solid var(--border-muted);
  }
  .page > .next-row {
    min-height: 0;
  }
  .head {
    display: flex;
    align-items: flex-start;
    gap: 8px;
  }
  .fold {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 9px;
    min-height: 24px;
    margin-left: -4px;
    padding: 0 4px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text-base);
    font: 500 12px/18px var(--font-sans);
    cursor: pointer;
  }
  .fold:hover {
    background: var(--overlay-hover);
  }
  .fold:focus-visible {
    outline: 1px solid var(--border-focus);
  }
  .fold .label {
    width: auto;
    color: inherit;
  }
  .chevron {
    display: inline-flex;
    color: var(--icon-muted);
    transition: transform 120ms ease;
  }
  .fold[aria-expanded="true"] .chevron {
    transform: rotate(90deg);
  }
  .head > .line {
    display: flex;
    flex: 1;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    min-width: 0;
    min-height: 24px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .by {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .head > .time,
  .head > .transcript-link {
    width: auto;
    font: 400 12px/24px var(--font-mono);
  }
  .head > .transcript-link {
    font-family: var(--font-sans);
  }
  .held {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 6px 0 0 20px;
  }
  .held:empty {
    display: none;
  }
  .quiet {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .short {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }
</style>
