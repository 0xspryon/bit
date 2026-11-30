<script lang="ts">
  /**
   * Write a brief file (A10 B8, bug-forge E): a help panel over the Briefs list, not a form.
   *
   * There is nothing to create — every moment already has a brief, bit's text when there is
   * no file. The panel helps write a file for a moment that has none, or start over: pick the
   * moment, copy the template (bit's current text for it, with its front matter), save it in
   * `briefs/`, then Refresh. Picking a moment fills the template, the file name and the path.
   * A moment whose file is in use says so: a second file for it leaves both unused.
   */
  import type { BriefRowView } from "@bit/contracts";
  import {
    BRIEF_GROUPS,
    briefFileName,
    briefFileText,
    briefsOfGroup,
  } from "@bit/prompts";

  import CopyButton from "./CopyButton.svelte";
  import { IconClose, IconFolder } from "../icons";

  let {
    folder,
    rows,
    checking,
    onrefresh,
    onclose,
  }: {
    /** `briefs/`'s absolute path. */
    folder: string;
    /** What each moment sends now. */
    rows: readonly BriefRowView[];
    checking: boolean;
    onrefresh: () => void;
    onclose: () => void;
  } = $props();

  /** The moment picked; until one is, the first that sends bit's text, else the first. */
  let chosen = $state<string | undefined>(undefined);
  let picked = $derived(
    chosen ??
      rows.find((row) => row.sending === "builtin")?.moment ??
      briefsOfGroup("planner")[0]?.id ??
      "planner-round",
  );
  const fieldId = $props.id();

  let spec = $derived(
    BRIEF_GROUPS.flatMap((group) => briefsOfGroup(group.id)).find(
      (each) => each.id === picked,
    ),
  );
  let row = $derived(rows.find((each) => each.moment === picked));
  let template = $derived(spec === undefined ? "" : briefFileText(spec));
  let fileName = $derived(briefFileName(picked));

  /** What a moment sends now, in the list: bit's text, or its file's label. */
  const stateOf = (moment: string): string => {
    const one = rows.find((each) => each.moment === moment);
    if (one === undefined || one.sending === "builtin") return "bit's text";
    return one.state === "file_missing" ? "file missing" : one.label;
  };
</script>

<svelte:window
  onkeydown={(event) => {
    if (event.key === "Escape") onclose();
  }}
/>

<aside class="panel" aria-labelledby="{fieldId}-title">
  <header>
    <h2 id="{fieldId}-title">Write a brief file</h2>
    <button type="button" class="close" aria-label="Close" onclick={onclose}
      ><IconClose width="14" height="14" /></button
    >
  </header>
  <div class="scroll">
    <p class="lead">
      There is nothing to create: every moment already has a brief, bit's text
      when there is no file. Write a file to change one moment's wording, or to
      start over from bit's current text.
    </p>

    <section class="step">
      <h3><span class="n">1</span>Pick the moment</h3>
      <div class="moments" role="radiogroup" aria-label="Moment">
        {#each BRIEF_GROUPS as group (group.id)}
          <p class="group">{group.label}</p>
          {#each briefsOfGroup(group.id) as each (each.id)}
            <button
              type="button"
              role="radio"
              aria-checked={picked === each.id}
              class={["moment", picked === each.id && "on"]}
              onclick={() => (chosen = each.id)}
            >
              <span class="mono">{each.id}</span>
              <span class="state">{stateOf(each.id)}</span>
            </button>
          {/each}
        {/each}
      </div>
    </section>

    <section class="step">
      <h3><span class="n">2</span>Copy the template</h3>
      <div class="template">
        <div class="template-head">
          <span class="mono">{fileName}</span>
          <CopyButton
            text={template}
            label="Copy template"
            words="Copy template"
          />
        </div>
        <pre class="mono">{template}</pre>
      </div>
      <p class="note">
        bit's current text for <span class="mono">{picked}</span>, with its
        front matter. Keep each <span class="mono">B.</span> block on its own line,
        once. The file name is free: the front matter names the moment.
      </p>
    </section>

    <section class="step">
      <h3><span class="n">3</span>Save it in briefs/, then Refresh</h3>
      <div class="path">
        <IconFolder width="13" height="13" /><span class="mono"
          >{folder}/{fileName}</span
        >
      </div>
      {#if row !== undefined && row.sending === "stored" && row.state !== "file_missing" && row.file !== null}
        <p class="note warn">
          <span class="mono">{row.file}</span> already words {picked}: a second
          file for it leaves both unused. Replace the text in that file, or
          remove it from the folder and then delete bit's copy to fall back to
          bit's text.
        </p>
      {:else if row?.state === "file_missing"}
        <p class="note">
          Its file is missing: a file saved under any name sends your text again
          after the next Refresh.
        </p>
      {/if}
      <div class="refresh-row">
        <button
          type="button"
          class="refresh"
          disabled={checking}
          onclick={onrefresh}>{checking ? "Checking…" : "Refresh"}</button
        >
        <p class="note">
          One Refresh reads agents and briefs. A file that breaks a rule shows
          under <em>not offered</em>, with the reason.
        </p>
      </div>
    </section>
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
    width: min(500px, 100%);
    box-sizing: border-box;
    border-left: 1px solid var(--border-base);
    background: var(--bg-base);
    box-shadow: -12px 0 32px rgb(0 0 0 / 0.18);
  }
  header {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: space-between;
    padding: 20px 20px 12px;
  }
  h2 {
    margin: 0;
    color: var(--text-base);
    font: 530 16px/22px var(--font-sans);
  }
  .close {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .close:hover {
    background: var(--overlay-hover);
  }
  .scroll {
    display: flex;
    flex-direction: column;
    gap: 22px;
    padding: 4px 20px 24px;
    overflow-y: auto;
  }
  .lead {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .step {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  h3 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .n {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    box-sizing: border-box;
    border: 1px solid var(--border-strong);
    border-radius: 50%;
    font: 500 11px/1 var(--font-sans);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .moments {
    display: flex;
    flex-direction: column;
    max-height: 260px;
    overflow-y: auto;
    border: 1px solid var(--border-base);
    border-radius: 6px;
  }
  .group {
    margin: 0;
    padding: 6px 10px 4px;
    background: var(--bg-layer-01);
    color: var(--text-faint);
    font: 600 10px/14px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .moment {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 10px;
    border: none;
    border-top: 1px solid var(--border-muted);
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-mono);
    text-align: left;
    cursor: pointer;
  }
  .moment:hover {
    background: var(--overlay-hover);
  }
  .moment.on {
    background: var(--bg-layer-02);
    box-shadow: inset 2px 0 0 var(--text-base);
  }
  .state {
    color: var(--text-muted);
    font: 400 11px/14px var(--font-sans);
  }
  .path {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    height: 32px;
    padding: 0 10px;
    box-sizing: border-box;
    overflow: hidden;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-deep);
    color: var(--icon-muted);
    font: 400 12px/16px var(--font-mono);
    white-space: nowrap;
  }
  .path .mono {
    overflow: hidden;
    color: var(--text-base);
    text-overflow: ellipsis;
  }
  .note {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .note.warn {
    color: var(--state-fg-warning);
  }
  .template {
    border: 1px solid var(--border-base);
    border-radius: 6px;
    overflow: hidden;
  }
  .template-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 6px 6px 12px;
    border-bottom: 1px solid var(--border-muted);
    background: var(--bg-layer-01);
    color: var(--text-muted);
    font: 400 12px/16px var(--font-mono);
  }
  pre {
    max-height: 260px;
    margin: 0;
    padding: 12px;
    overflow-y: auto;
    background: var(--bg-deep);
    color: var(--text-base);
    font: 400 12px/20px var(--font-mono);
    white-space: pre-wrap;
  }
  .refresh-row {
    display: flex;
    align-items: flex-start;
    gap: 12px;
  }
  .refresh {
    flex: none;
    height: 32px;
    padding: 0 14px;
    border: 1px solid var(--bg-inverse);
    border-radius: 6px;
    background: var(--bg-inverse);
    color: var(--bg-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .refresh:disabled {
    opacity: 0.6;
    cursor: default;
  }
</style>
