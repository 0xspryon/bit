<script lang="ts">
  /**
   * The attempts a closing main agent cited (A9 H4d2), each with the conditions it tested
   * under and its transcript. On the intent's own page (`page`, A20) the conditions wrap: they
   * are what the closure stands on.
   */
  import type { IntentView } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import {
    attemptChip,
    durationText,
    pillWords,
    whenText,
  } from "../goalFormat";
  import { IconExternal } from "../icons";
  import { transcriptPlace } from "../intentActs.svelte";
  import { citedAttempts } from "../intentText";
  import { applyPlace, pathOf } from "../place";
  import { routedInApp } from "../placeLink";
  import AttemptChip from "./AttemptChip.svelte";

  let {
    app,
    intent,
    now,
    page = false,
  }: { app: App; intent: IntentView; now: number; page?: boolean } = $props();

  let cited = $derived(citedAttempts(intent, app.intents));
</script>

<ol class={{ page }}>
  {#each cited as each (each.attemptId)}
    {@const chip =
      each.attempt === undefined ? undefined : attemptChip(each.attempt)}
    <li class="attempt cited" data-cited={each.attemptId}>
      <div class="attempt-row line">
        <span class="label mono"
          >{each.attempt === undefined
            ? "Attempt"
            : `Attempt ${String(each.attempt.number)}`}</span
        >
        <span class="chip-cell"
          >{#if chip !== undefined}<AttemptChip
              label={chip.label}
              kind={chip.kind}
            />{/if}</span
        >
        {#if chip?.reason !== undefined}
          <span class="why" title={chip.reason}>{chip.reason}</span>
        {/if}
        <span
          class="who"
          title={each.attempt === undefined
            ? ""
            : `${each.attempt.conditions === "" ? "" : `${each.attempt.conditions} · `}${pillWords(each.attempt.pill, app.harnesses)}`}
        >
          {#if each.attempt !== undefined && each.attempt.conditions !== ""}{each
              .attempt.conditions}<span class="faint">{" · "}</span>{/if}<span
            class="faint"
            title={each.of?.question ?? ""}
            >{each.of === undefined
              ? "an attempt this page has not read"
              : each.of.intentId === intent.intentId
                ? "of this intent"
                : "of another intent"}</span
          >{#if each.attempt !== undefined}<span class="faint">{" · "}</span
            ><span class="mono faint"
              >{pillWords(each.attempt.pill, app.harnesses)}</span
            >{/if}
        </span>
        <span
          class="time mono"
          title={each.attempt === undefined
            ? ""
            : whenText(each.attempt.startedAt)}
          >{each.attempt === undefined
            ? ""
            : durationText(
                each.attempt.startedAt,
                each.attempt.endedAt ?? now,
              )}</span
        >
        <a
          class="transcript-link"
          href={pathOf(transcriptPlace(app, each.attemptId, each.of?.intentId))}
          aria-label="Transcript of the cited {each.attempt === undefined
            ? 'attempt'
            : `attempt ${String(each.attempt.number)}`}"
          onclick={(event) => {
            if (!routedInApp(event)) return;
            event.preventDefault();
            void applyPlace(
              app,
              transcriptPlace(app, each.attemptId, each.of?.intentId),
            );
          }}>Transcript <IconExternal width="9" height="9" /></a
        >
      </div>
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
  .chip-cell {
    display: inline-flex;
    flex: none;
    width: 150px;
    min-width: 0;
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
  @container (max-width: 820px) {
    .label {
      width: 68px;
    }
    .chip-cell {
      width: 134px;
    }
    .time {
      width: 44px;
    }
  }
  .page {
    font: 400 12px/18px var(--font-sans);
  }
  .page .attempt-row {
    flex-wrap: wrap;
    gap: 4px 10px;
    padding: 8px 0;
  }
  .page .label,
  .page .chip-cell {
    width: auto;
  }
  .page .time {
    width: auto;
    margin-left: auto;
  }
  .page .who {
    flex: 1 0 100%;
    order: 1;
    overflow: visible;
    overflow-wrap: anywhere;
    white-space: normal;
  }
</style>
