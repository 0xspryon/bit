<script lang="ts">
  /**
   * The planner's input for this goal, shown exactly as the planner will receive it.
   *
   * **The text is the server's, byte for byte.** Nothing here formats, re-wraps or
   * summarises it: the panel's whole claim is that an operator is reading the string a
   * planner round is prompted with, and a browser that assembled any part of it could not
   * make that claim. It is rendered in a `<pre>` for the same reason — the briefing's
   * headings, indentation and per-case numbering are its own structure, and turning them
   * into HTML would be a second rendering to keep honest.
   *
   * **It names everything, one line per observation** (thin briefing 2). Every intent and
   * every observation of the goal is named; no observation's full record is printed — each
   * is one `read_observation` away for the planner. The counts line says so.
   * The text is the same renderer's as a round's task, what changed included; only the
   * round's own "why it started" line is decided when it starts.
   *
   * **Over the ceiling there is no text at all, and the panel says both numbers.** The
   * server refuses to build a briefing that exceeds `GOAL_BRIEFING_MAX_CHARS` rather than
   * shortening one, so the honest thing to show is the refusal: what it rendered to, what
   * the limit is, and what can be done about it. A shortened briefing would let a planner
   * reason from a gap it cannot see, which is the failure this whole panel exists to make
   * visible before a round is ever opened.
   *
   * The size is a character count and is labelled as one. There is no tokenizer on this
   * seam, so it is an approximation of what a provider will charge for — an honest one,
   * because it is visibly not a token count rather than a token count that is quietly
   * wrong.
   *
   * **Copy** (A9 H5; slice 4a fix 1, L2) copies the rendered text as it stands, and a status
   * line says what happened: copied, with the count, or refused — the clipboard needs a
   * secure context and the browser's leave — with what to do instead.
   */
  import Button from "./Button.svelte";
  import { IconCopy } from "../icons";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let briefing = $derived(app.goalBriefing);
  /** What the last Copy did, said under the header until the next one. */
  let copyStatus = $state<"" | "copied" | "failed">("");
  let copiedChars = $state(0);
  const copy = (): void => {
    if (briefing === undefined) return;
    const text = briefing.rendered;
    const clipboard =
      typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (clipboard === undefined) {
      copyStatus = "failed";
      return;
    }
    clipboard.writeText(text).then(
      () => {
        copiedChars = text.length;
        copyStatus = "copied";
      },
      () => {
        copyStatus = "failed";
      },
    );
  };
  /** Thousands separators: a six-figure character count is unreadable without them. */
  let number = new Intl.NumberFormat();
  /**
   * How much of the ceiling the briefing uses, as a percentage, or `undefined` when there
   * is no briefing to measure. Clamped at 100 for display only; the figures beside it are
   * never clamped.
   */
  let usedPercent = $derived(
    briefing === undefined || briefing.maxChars <= 0
      ? undefined
      : Math.min(
          100,
          Math.round((briefing.sizeChars / briefing.maxChars) * 100),
        ),
  );
</script>

<section aria-label="Planner briefing" class="briefing">
  <!-- A9 H5's toolbar: what this is, its size against the ceiling with a bar, and Copy. -->
  <div class="head">
    <p class="about">
      Exactly what every stage of the planner's next round is given, before the
      earlier stages' drafts. Each round's actual briefings are kept on the
      Planner tab, per stage.
    </p>
    {#if briefing !== undefined}
      <span class="size"
        ><span class="figure">{number.format(briefing.sizeChars)}</span> / {number.format(
          briefing.maxChars,
        )} characters · ceiling set by the server</span
      >
      <span
        class="meter"
        role="meter"
        aria-label="Briefing size against the ceiling"
        aria-valuemin={0}
        aria-valuemax={briefing.maxChars}
        aria-valuenow={briefing.sizeChars}
        title={usedPercent === undefined ? "" : `${String(usedPercent)}%`}
        ><span class="fill" style:width="{usedPercent ?? 0}%"></span></span
      >
      <span class="copy"
        ><Button size="sm" variant="outline" onclick={copy}
          ><IconCopy width="12" height="12" aria-hidden="true" />Copy</Button
        ></span
      >
    {/if}
    <span
      class={["copy-status", copyStatus === "failed" && "error"]}
      role="status"
    >
      {copyStatus === "copied"
        ? `Copied the briefing: ${number.format(copiedChars)} characters.`
        : copyStatus === "failed"
          ? "Couldn't copy: this browser refused the clipboard. Select the text below and copy it instead."
          : ""}
    </span>
  </div>

  {#if app.goalBriefingState === "failed"}
    <!--
      One block for both failures, because to a reader they are the same shape of
      answer: a sentence instead of a briefing. The two numbers are shown when the
      refusal carried them, which is what distinguishes "over the ceiling" from
      "the server did not answer".
    -->
    <p class="error" role="alert">{app.goalBriefingDetail}</p>
    {#if app.goalBriefingSize !== undefined && app.goalBriefingCeiling !== undefined}
      <dl class="figures">
        <dt>Rendered size</dt>
        <dd>{number.format(app.goalBriefingSize)} characters</dd>
        <dt>Ceiling</dt>
        <dd>
          {number.format(app.goalBriefingCeiling)} characters, from GOAL_BRIEFING_MAX_CHARS
        </dd>
        <dt>Over by</dt>
        <dd>
          {number.format(app.goalBriefingSize - app.goalBriefingCeiling)} characters
        </dd>
      </dl>
      <p class="hint">
        Too large to send — the planner never reasons from a gap it can't see.
      </p>
    {/if}
  {:else if briefing === undefined}
    <p class="hint" role="status">
      {app.goalBriefingState === "loading"
        ? "Reading the briefing…"
        : "The briefing has not been read yet."}
    </p>
  {:else}
    <pre
      class="rendered"
      title="{number.format(
        briefing.observationCount,
      )} observation{briefing.observationCount === 1
        ? ''
        : 's'}, {number.format(
        briefing.intentCount,
      )} intent{briefing.intentCount === 1
        ? ''
        : 's'}, none omitted, prepared at graph sequence {briefing.preparedAtSequence}">{briefing.rendered}</pre>
    {#if app.goalBriefingState === "loading"}
      <p class="hint" role="status">Re-reading…</p>
    {/if}
  {/if}
</section>

<style>
  /* A9 H5: the toolbar, then the briefing filling the tab. */
  .briefing {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 14px;
    min-height: 0;
  }
  .head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 16px;
  }
  .about {
    flex: 1 1 420px;
    max-width: 680px;
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/18px var(--font-sans);
  }
  .size {
    margin-left: auto;
    max-width: 270px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
  .figure {
    color: var(--text-base);
  }
  .meter {
    flex: none;
    width: 92px;
    height: 4px;
    overflow: hidden;
    border-radius: 2px;
    background: var(--border-base);
  }
  .fill {
    display: block;
    height: 100%;
    background: var(--text-base);
  }
  .copy :global(.btn) {
    gap: 6px;
    min-height: 28px;
    padding: 0 10px;
    border-color: var(--border-base);
    border-radius: 5px;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  .copy-status {
    flex-basis: 100%;
    font-size: 12px;
    color: var(--text-muted);
  }
  .copy-status:empty {
    display: contents;
  }
  p {
    margin: 0;
    font-size: 13px;
    line-height: var(--lh-base);
  }
  .hint {
    font-size: 12px;
    line-height: var(--lh-compact);
    color: var(--text-muted);
  }
  .error {
    color: var(--state-fg-danger);
    font-size: 12px;
    line-height: var(--lh-compact);
  }
  .figures {
    display: grid;
    grid-template-columns: 110px 1fr;
    gap: 6px 12px;
    margin: 0;
    font-size: 12px;
  }
  .figures dt {
    color: var(--text-faint);
  }
  .figures dd {
    margin: 0;
    color: var(--text-base);
    font-variant-numeric: tabular-nums;
  }
  /*
    The briefing fills the tab and scrolls inside (A9 H5). `white-space: pre-wrap` keeps the
    server's own line breaks and wraps a long line instead of hiding its end behind a sideways
    scroll (goal port G2 fix 1); `overflow-wrap: anywhere` breaks a long URL or id. No
    `tabindex`: Svelte rejects a focusable `pre`, so it scrolls with the pointer only.
  */
  .rendered {
    flex: 1;
    min-height: 0;
    overflow: auto;
    margin: 0;
    padding: 18px 20px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-deep);
    color: var(--text-muted);
    font: 400 12px/20px var(--font-mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    tab-size: 2;
  }
</style>
