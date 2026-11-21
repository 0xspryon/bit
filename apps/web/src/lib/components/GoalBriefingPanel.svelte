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
   * **It omits nothing** (the spec's decision 11). Every intent of the goal and every
   * observation under all of them. The counts line says so, and says it in a checkable
   * form — "0 omitted" rather than silence — because an operator has no other way to tell
   * a complete briefing from one that quietly dropped the oldest evidence.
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

<section aria-labelledby="briefing-heading" class="briefing">
  <div class="head">
    <h2 id="briefing-heading">Planner briefing</h2>
    {#if briefing !== undefined}
      <span class="size">
        {number.format(briefing.sizeChars)} of {number.format(
          briefing.maxChars,
        )}
        characters{usedPercent === undefined
          ? ""
          : ` (${String(usedPercent)}%)`}
      </span>
      <Button size="sm" variant="outline" onclick={copy}>Copy</Button>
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

  <p class="hint">
    Exactly what every stage of the planner's next round is given, before the
    earlier stages' drafts: no earlier conversation and no summary. It omits
    nothing below the server's ceiling, so this is the whole record the planner
    reasons from. Each round's actual briefings are kept on the Planner tab, per
    stage.
  </p>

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
        No briefing was built. The server never shortens one: a planner given a
        shorter brief would reason from a gap it could not see.
      </p>
    {/if}
  {:else if briefing === undefined}
    <p class="hint" role="status">
      {app.goalBriefingState === "loading"
        ? "Reading the briefing…"
        : "The briefing has not been read yet."}
    </p>
  {:else}
    {#if briefing.whatChanged !== undefined}
      <!-- What changed since the previous round, as the next round's task carries it after
           its opening (slice 6c §6, goal port D1): the server's text, byte for byte. -->
      <h3 class="sub" id="briefing-changed">What changed</h3>
      <p class="hint">
        The next round's task carries this after its opening, which says why the
        round started.
      </p>
      <pre
        class="rendered changed"
        aria-labelledby="briefing-changed">{briefing.whatChanged}</pre>
    {/if}
    <p class="counts">
      {number.format(briefing.observationCount)} observation{briefing.observationCount ===
      1
        ? ""
        : "s"}, {number.format(briefing.intentCount)} intent{briefing.intentCount ===
      1
        ? ""
        : "s"}, {briefing.omittedObservationIds.length} omitted, prepared at graph
      sequence {briefing.preparedAtSequence}.
      {briefing.truncated ? "Truncated." : "Not truncated."}
    </p>
    <pre class="rendered">{briefing.rendered}</pre>
    {#if app.goalBriefingState === "loading"}
      <p class="hint" role="status">Re-reading…</p>
    {/if}
  {/if}
</section>

<style>
  .briefing {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }
  h2 {
    margin: 0;
    font: 600 11px/var(--lh-compact) var(--font-sans);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-faint);
  }
  .copy-status {
    flex-basis: 100%;
    font-size: 12px;
    color: var(--text-muted);
  }
  .copy-status:empty {
    display: contents;
  }
  .size {
    margin-left: auto;
    font-size: 12px;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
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
  .counts {
    font-size: 12px;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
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
    A tall scroll box rather than the whole page: a briefing is routinely thousands of
    lines, and a panel that pushed the intent list and the end control off the bottom of
    the goal would make the briefing the page. `white-space: pre` keeps the server's own
    line breaks and does not wrap, because wrapping a briefing's indented case blocks
    would change how its structure reads.

    No `tabindex`, matching the transcript panels: Svelte's `a11y_no_noninteractive_tabindex`
    rejects a focusable `pre`, and there is no role that both satisfies it and is true of
    this element. The consequence is real and worth naming rather than papering over — the
    inner box is scrollable with the pointer and, in browsers that implement it, with
    caret browsing, but it is not in the tab order.
  */
  .sub {
    margin: 4px 0 0;
    font: 600 11px/var(--lh-compact) var(--font-sans);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-faint);
  }
  .rendered.changed {
    max-height: 30dvh;
  }
  .rendered {
    max-height: 60dvh;
    overflow: auto;
    margin: 0;
    padding: 12px 14px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 400 12px/1.55 var(--font-mono);
    white-space: pre;
    tab-size: 2;
  }
</style>
