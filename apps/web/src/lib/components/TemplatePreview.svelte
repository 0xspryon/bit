<script lang="ts">
  /**
   * What bit sends, rendered against mock data (A10 T5).
   *
   * The text being edited — saved or not — rendered with the same engine the server sends
   * with, against a built-in sample scenario (`@bit/prompts`'s mock scenarios), which never
   * reads a real goal. Filled variables are tinted so the operator can tell their words from
   * the app's; locked blocks open up to the text the app inserts, in mono, their label kept.
   * The operator's mock message, when the moment carries one, follows the framing as it
   * would on the wire.
   *
   * The count is everything bit sends, the tag included; it excludes what the harness adds.
   * For a planner round it is measured against the briefing ceiling, with the breakdown:
   * the briefing is what grows, and over the ceiling a planner brief is refused, not cut.
   */
  import type { PromptTemplate } from "@bit/contracts";
  import {
    OPERATOR_MESSAGE_FOLLOWS,
    renderSegments,
    type BitMessageKind,
    type PreviewScenario,
    type TemplateSpec,
  } from "@bit/prompts";

  import {
    blockLabel,
    previewSize,
    type PreviewBriefing,
  } from "../promptEditor";
  import CopyButton from "./CopyButton.svelte";

  let {
    template,
    spec,
    kind,
    scenarios,
    title,
    ceiling,
    briefing,
    chosen = $bindable(""),
  }: {
    template: PromptTemplate;
    spec: TemplateSpec;
    kind: BitMessageKind;
    scenarios: readonly PreviewScenario[];
    /** "What bit sends · Opening". */
    title: string;
    /** The server's briefing ceiling, for a planner round; absent elsewhere. */
    ceiling?: number | undefined;
    /**
     * How the round's briefing figures in the count: the brief's own `briefing` variable
     * (the planner round brief), or a sample briefing's length sent after this text (the
     * main agent's opening). Absent for anything that is not a planner round.
     */
    briefing?: PreviewBriefing | undefined;
    /** The scenario picked, by id; "" for the first. The side panel reads it (T5). */
    chosen?: string;
  } = $props();

  let scenario = $derived(
    scenarios.find((each) => each.id === chosen) ?? scenarios[0],
  );
  /** Everything bit sends: the tagged message, and a round's briefing after an opening. */
  let size = $derived(
    previewSize({ template, spec, kind, scenario, briefing }),
  );
  let segments = $derived(renderSegments(template, spec, size.values));
  let framing = $derived(size.framing);
  let sent = $derived(size.sent);
  let total = $derived(size.total);
  const count = (value: number): string => value.toLocaleString("en-US");
</script>

<div class="preview">
  {#if scenarios.length > 1}
    <label class="picker">
      <span class="picker-label">Rendered against</span>
      <select
        aria-label="Sample scenario"
        value={scenario?.id ?? ""}
        onchange={(event) => (chosen = event.currentTarget.value)}
      >
        {#each scenarios as each (each.id)}
          <option value={each.id}>{each.label}</option>
        {/each}
      </select>
    </label>
  {/if}
  {#if scenario !== undefined}
    <p class="detail">{scenario.detail}</p>
  {/if}
  <p class="mock">Mock data — previews never read your goals.</p>

  <div class="bar">
    <span class="bar-title">{title}</span>
    <span class="count mono" data-count={total}
      >{#if ceiling !== undefined && briefing !== undefined}{count(total)} / {count(
          ceiling,
        )}{:else}{count(total)} characters{/if}</span
    >
    <CopyButton text={sent} label="Copy text" />
  </div>

  <div class="sent" aria-label="What bit sends">
    {#each segments as segment, index (index)}{#if segment.kind === "variable"}<mark
          class="filled"
          title={`{{ V.${segment.name} }}`}>{segment.text}</mark
        >{:else if segment.kind === "block"}<span
          class="locked"
          data-block={segment.block}
          ><span class="locked-label"
            >{blockLabel(spec, segment.block)} · inserted by the app</span
          >{segment.text}</span
        >{:else}{segment.text}{/if}{/each}{#if scenario?.operatorMessage !== undefined && framing !== ""}<span
        class="follows">{`\n\n${OPERATOR_MESSAGE_FOLLOWS}\n\n`}</span
      ><span class="operator">{scenario.operatorMessage}</span
      >{:else if scenario?.operatorMessage !== undefined}<span class="operator"
        >{scenario.operatorMessage}</span
      >{/if}
  </div>

  <p class="foot">
    Counts only what bit sends. The harness adds its own system prompt, tool
    definitions and CLAUDE.md / AGENTS.md, not counted here.
  </p>
</div>

<style>
  .preview {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .picker {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .picker select {
    padding: 4px 6px;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    background: var(--bg-base);
    color: var(--text-base);
    font: inherit;
  }
  .picker-label {
    color: var(--text-faint);
  }
  .detail,
  .mock,
  .foot {
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .mock {
    color: var(--state-fg-info);
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-top: 4px;
  }
  .bar-title {
    flex: 1;
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
  }
  .count {
    color: var(--text-muted);
    font-size: 12px;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .sent {
    max-height: 60vh;
    padding: 12px 14px;
    overflow: auto;
    border: 1px solid var(--border-muted);
    border-radius: 8px;
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .filled {
    padding: 0 2px;
    border-radius: 3px;
    background: var(--state-bg-info);
    color: var(--state-fg-info);
  }
  .locked {
    display: block;
    padding: 6px 10px;
    border: 1px dashed var(--border-strong);
    border-radius: 6px;
    background: var(--bg-base);
    color: var(--text-muted);
    font: 400 12px/18px var(--font-mono);
  }
  .locked-label {
    display: block;
    margin-bottom: 2px;
    color: var(--text-faint);
    font: 500 11px/16px var(--font-sans);
  }
  .follows {
    color: var(--text-faint);
    font-family: var(--font-mono);
    font-size: 12px;
  }
  .operator {
    color: var(--text-muted);
    font-style: italic;
  }
</style>
