<script lang="ts">
  /**
   * A finding's Report draft (A14 P1, P3): the accepted markdown as it is, with Copy. A long
   * one is cut to a few screens' lines, never put in a scroll box: "Show the whole report"
   * opens it in the page. Under it, folded, the reviewer's notes, and quietly who accepted it
   * and its id. A report written from an older revision says what the finding says now that
   * it does not: **behind**, never invalid.
   */
  import {
    citedIdentityWords,
    type FindingDetailView,
    type FindingProofFileView,
  } from "@bit/contracts";

  import type { FindingsState } from "../findings.svelte";
  import { changedSince, listed } from "../findingsText";
  import { acceptedByWords } from "../reportsText";
  import { IconAngleDown, IconAngleRight, IconHistory } from "../icons";
  import CopyButton from "./CopyButton.svelte";
  import FindingSection from "./FindingSection.svelte";
  import FindingText from "./FindingText.svelte";
  import When from "./When.svelte";

  let {
    findings,
    page,
    proofs,
    notesAbove,
  }: {
    findings: FindingsState;
    page: FindingDetailView;
    proofs: ReadonlyMap<string, FindingProofFileView>;
    /** The reviewer's notes are open at the top of the page: they are not folded here too. */
    notesAbove: boolean;
  } = $props();

  const report = $derived(page.report);
  const current = $derived(
    page.history.find((each) => each.revision === page.finding.revision),
  );
  /** Said on the finding's current revision only: an old one is not what it is behind. */
  const behind = $derived.by(() => {
    if (
      report === null ||
      current === undefined ||
      page.shown.revision !== current.revision ||
      report.sourceRevision >= current.revision
    )
      return undefined;
    const source = page.history.find(
      (each) => each.revision === report.sourceRevision,
    );
    return {
      source: report.sourceRevision,
      current,
      ...(source === undefined
        ? { changes: [], unchanged: [] }
        : changedSince(source, current)),
    };
  });

  let whole = $state(false);
  /** It is longer than its cut box, as drawn at this width. */
  let long = $state(false);
  let notesOpen = $state(false);

  /** Measures the cut box while it is cut; its width moves with the page and its text. */
  const measured = (node: HTMLElement) => {
    const check = () => {
      if (!whole) long = node.scrollHeight - node.clientHeight > 1;
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(node);
    return () => observer.disconnect();
  };
  /** The browser scrolls a cut box to what Tab or Find in page reached in it: open it. */
  const reached = (event: Event & { currentTarget: HTMLElement }) => {
    if (whole || event.currentTarget.scrollTop === 0) return;
    event.currentTarget.scrollTop = 0;
    whole = true;
  };
</script>

{#snippet accepted()}
  {#if report?.acceptedBy !== undefined}
    <span class="faint" data-part="accepted-by"
      >{acceptedByWords({
        decidedBy: report.acceptedBy,
        needsOperator: report.needsOperator,
      })}{#if report.reportId !== undefined}{` · report `}<span class="mono"
          >{report.reportId}</span
        >{/if}</span
    >
  {/if}
{/snippet}

{#snippet copy()}
  {#if report !== null}
    <CopyButton text={report.content} label="Copy the report" words="Copy" />
  {/if}
{/snippet}

<FindingSection
  title="Report draft"
  label="Report"
  part="report"
  aside={report === null
    ? undefined
    : `written from revision ${String(report.sourceRevision)} · plain markdown`}
  end={copy}
>
  {#if report === null}
    <p class="none">No report yet.</p>
  {:else}
    {#if behind !== undefined}
      <div class="behind" data-part="behind">
        <p class="behind-title">
          <IconHistory width="14" height="14" aria-hidden="true" />
          <span
            >Report is behind the finding (written from revision {behind.source},
            finding is at {behind.current.revision})</span
          >
        </p>
        {#if behind.changes.length > 0}
          <span class="label">Changed since revision {behind.source}</span>
          <ul>
            {#each behind.changes as change (`${change.label}${change.mark}`)}
              <li data-part="changed">
                <span class="mark" aria-hidden="true">{change.mark}</span>
                <span
                  >{change.label}{change.mark === "−" ? " removed" : ""}: {change.text}</span
                >
              </li>
            {/each}
          </ul>
        {/if}
        <p class="behind-foot" data-part="behind-foot">
          Revision {behind.current.revision} · <When
            at={behind.current.createdAt}
          /> · {behind.current.author === "bit"
            ? "bit"
            : "Planner"}.{#if behind.unchanged.length > 0}{` Nothing else changed: ${listed(behind.unchanged)} ${behind.unchanged.length === 1 ? "is" : "are"} as the report has ${behind.unchanged.length === 1 ? "it" : "them"}.`}{/if}
        </p>
      </div>
    {/if}
    <pre
      class={["report-text", !whole && "cut"]}
      data-part="report-text"
      onscroll={reached}
      {@attach measured}><FindingText
        {findings}
        text={report.content}
        {proofs}
        raw
      /></pre>
    {#if long}
      <button
        type="button"
        class="whole"
        aria-expanded={whole}
        onclick={() => (whole = !whole)}
        >{whole ? "Show less of the report" : "Show the whole report"}</button
      >
    {/if}
    {#if report.identities !== undefined}
      <!-- The identity requests the report cites (Follow-ups M; encv R1-n2), in the words
           its review session shows them. -->
      <p class="quiet" data-part="identities">
        Identity requests: {#each report.identities as mark, index (`${mark.caidoId} ${mark.actorId}`)}{index ===
          0
            ? ""
            : " · "}<span class="mono">{mark.caidoId}</span>
          <span data-identifies={mark.actorId}>{citedIdentityWords(mark)}</span
          >{/each}
      </p>
    {/if}
    {#if report.reviewNotes !== null && !notesAbove}
      <div class="notes-row">
        <button
          type="button"
          class="notes"
          aria-expanded={notesOpen}
          onclick={() => (notesOpen = !notesOpen)}
        >
          {#if notesOpen}<IconAngleDown
              width="12"
              height="12"
            />{:else}<IconAngleRight width="12" height="12" />{/if}
          Reviewer's notes
        </button>
        {@render accepted()}
      </div>
      {#if notesOpen}
        <p class="notes-text" data-part="review-notes">
          <FindingText {findings} text={report.reviewNotes} {proofs} />
        </p>
      {/if}
    {:else if report.acceptedBy !== undefined}
      <p class="quiet">{@render accepted()}</p>
    {/if}
  {/if}
</FindingSection>

<style>
  /* A14's 30px button, for the page's Copy alone: other pages' Copy keeps its look. */
  :global([data-part="report"] .end .copy.worded) {
    height: 30px;
    padding: 0 12px;
    border-color: var(--border-strong);
  }
  .none {
    margin: 0;
    color: var(--text-faint);
    font: 400 13px/20px var(--font-sans);
  }
  .behind {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 14px 16px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
  }
  .behind-title {
    display: flex;
    gap: 10px;
    margin: 0;
    color: var(--text-base);
    font: 530 14px/20px var(--font-sans);
  }
  .behind-title :global(svg) {
    flex: none;
    margin-top: 3px;
    color: var(--icon-base);
  }
  .label {
    color: var(--text-faint);
    font: 500 10px/14px var(--font-sans);
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }
  ul {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 8px 10px;
    border-radius: var(--radius-md);
    background: var(--bg-layer-02);
    color: var(--text-base);
    font: 400 12px/18px var(--font-mono);
    list-style: none;
  }
  li {
    display: grid;
    grid-template-columns: 18px minmax(0, 1fr);
    gap: 8px;
    overflow-wrap: anywhere;
  }
  .mark {
    color: var(--text-muted);
  }
  .behind-foot {
    margin: 0;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  .report-text {
    --lines: 27;
    box-sizing: border-box;
    margin: 0;
    padding: 14px 16px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 400 12px/20px var(--font-mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  /* Whole lines: the cut never runs through one. */
  .report-text.cut {
    max-height: calc(15px + var(--lines) * 20px);
    overflow: hidden;
  }
  @container (max-width: 860px) {
    .report-text {
      --lines: 14;
    }
  }
  .whole {
    align-self: flex-start;
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
    cursor: pointer;
  }
  .whole:hover {
    color: var(--text-base);
  }
  .notes-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    padding: 6px 2px 0;
    font: 400 12px/16px var(--font-sans);
  }
  .notes {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-base);
    font: inherit;
    cursor: pointer;
  }
  .notes :global(svg) {
    color: var(--icon-muted);
  }
  .notes:focus-visible,
  .whole:focus-visible {
    outline: 1px solid var(--border-focus);
    outline-offset: 2px;
  }
  .notes-text {
    margin: 0;
    padding: 2px 2px 0 22px;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .quiet {
    margin: 0;
    padding: 4px 2px 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .faint {
    color: var(--text-faint);
  }
  .mono {
    font-family: var(--font-mono);
  }
</style>
