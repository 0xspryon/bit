<script lang="ts">
  /**
   * Target settings › Agents (A10 T2): the agent definitions — what bit sends each kind of
   * agent — as this target has them. A row opens the definition's editor (T3).
   *
   * **Hidden this slice** (the operator's rule: never show an edit that changes nothing):
   * - **The challenger** — no flow runs one until goal-loop slice 4, which shows it
   *   (`DefinitionSpec.hiddenUntil`).
   * - **The quota probe** — arrives with quotas, goal-loop slice 7; the server lists none.
   * - **New agent definition** (T9) — custom challengers and workers arrive with goal-loop
   *   slices 4 and 5.
   * - **Archive, Restore and the Active · Archived · All filter** (T8) — only customs are
   *   archived, so they arrive with them, slices 4 and 5.
   */
  import { builtInDefinition, roleSpec } from "@bit/prompts";
  import { tick } from "svelte";

  import { definitionSearchText, matchesSearch } from "../promptEditor";

  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import { dayLabel, editorName, promptStateLabel } from "../promptEditor";
  import { changedParts, itemKeyOf } from "../prompts.svelte";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let prompts = $derived(app.prompts);
  let view = $derived(
    prompts.indexTargetId === app.viewTargetId ? prompts.index : undefined,
  );
  let query = $state("");
  let all = $derived(
    (view?.definitions ?? []).filter(
      // Hidden until the slice named on its built-in (the challenger: slice 4). The server
      // does not list it either; this is the belt to that brace.
      (row) => builtInDefinition(row.id)?.hiddenUntil === undefined,
    ),
  );
  /**
   * The search (A10 T2) matches the name, the role, the description and bit's text for the
   * definition (`definitionSearchText`) — bit's built-in text, which the browser holds; a
   * target's edited text is not on the index, and reading every definition to search it
   * would be one request per row.
   */
  let rows = $derived(
    all.filter((row) =>
      matchesSearch(
        query,
        definitionSearchText(row.id, row.role, row.description),
      ),
    ),
  );
  let targetName = $derived(app.selected?.name ?? app.viewTargetId);
  /**
   * A row action (Reset to built-in, Use bit's new text), then focus back on that row's
   * name: the button it was pressed on goes away with the state it offered, and focus
   * would otherwise fall to the page body (slice 3 review 2, L-c).
   */
  const resetRow = async (
    id: string,
    version: number,
    parts?: Parameters<typeof prompts.resetFromIndex>[4],
  ): Promise<void> => {
    await prompts.resetFromIndex(
      app.viewTargetId,
      "definition",
      id,
      version,
      parts,
    );
    await tick();
    document
      .querySelector<HTMLElement>(
        `li[data-definition="${CSS.escape(id)}"] .name a`,
      )
      ?.focus();
  };
</script>

<div class="page">
  <header class="head">
    <div class="titles">
      <h1>Agents</h1>
      <p>
        What bit sends each kind of agent — the first message of its session;
        the harness adds its own system prompt. bit builds every message from
        the text as last saved, so an edit applies from the next message it
        sends — in running goals too.
      </p>
      <p class="scope">
        These apply to <span class="mono">{targetName}</span> only.
      </p>
    </div>
  </header>

  <div class="body">
    {#if view === undefined}
      {#if prompts.indexState === "failed"}
        <Banner tone="danger">{prompts.indexDetail}</Banner>
        <div>
          <Button onclick={() => void prompts.loadIndex(app.viewTargetId)}>
            Try again
          </Button>
        </div>
      {:else}
        <p class="quiet" role="status">
          Reading this target's agent definitions…
        </p>
      {/if}
    {:else}
      {#if prompts.indexActionDetail !== ""}
        <Banner tone="danger">{prompts.indexActionDetail}</Banner>
      {/if}
      <div class="tools-row">
        <input
          class="search"
          type="search"
          aria-label="Search agents"
          placeholder="Search agents"
          value={query}
          oninput={(event) => (query = event.currentTarget.value)}
        />
      </div>
      <section class="table" aria-label="Agent definitions">
        <div class="row header" role="presentation">
          <span>Name</span>
          <span>Role</span>
          <span>State</span>
          <span>Used by</span>
          <span>Edited</span>
        </div>
        <ul>
          {#each rows as row (row.id)}
            <li class="row" data-definition={row.id}>
              <span class="name">
                <a
                  class="mono id"
                  href={app.targetSettingsHref("agents", row.id)}
                  onclick={(event) => {
                    event.preventDefault();
                    app.openTargetSettings("agents", row.id);
                  }}>{row.id}</a
                >
                <span class="purpose">{row.description}</span>
              </span>
              <span class="role">{roleSpec(row.role).label}</span>
              <span class={["state", row.state]}>
                <span class={["state-chip", row.state]}
                  >{promptStateLabel(row.state)}</span
                >
                {#if row.state === "unreadable"}
                  <span class="state-note"
                    >This target's stored text for it can't be read by this
                    build, so its messages are refused. Reset puts bit's text
                    back.</span
                  >
                  <span class="state-actions">
                    <Button
                      size="sm"
                      variant="outline"
                      loading={prompts.indexBusy ===
                        itemKeyOf("definition", row.id)}
                      disabled={prompts.indexBusy !== ""}
                      onclick={() => void resetRow(row.id, row.version)}
                      >Reset to built-in</Button
                    >
                  </span>
                {:else if row.state === "changed"}
                  <span class="state-note"
                    >bit updated its built-in <span class="mono">{row.id}</span
                    >; your edit stays in use until you switch.</span
                  >
                  <!-- Compare (your edit beside bit's new text) is "coming later" (A10 T2). -->
                  <span class="state-actions">
                    <Button
                      size="sm"
                      variant="outline"
                      loading={prompts.indexBusy ===
                        itemKeyOf("definition", row.id)}
                      disabled={prompts.indexBusy !== ""}
                      onclick={() =>
                        void resetRow(
                          row.id,
                          row.version,
                          changedParts(row.parts),
                        )}>Use bit's new text</Button
                    >
                  </span>
                {/if}
              </span>
              <span class="used">{row.usedBy}</span>
              <span class="edited mono"
                >{row.editedAt === null
                  ? "—"
                  : `${dayLabel(row.editedAt)} · ${editorName(row.editedBy)}`}</span
              >
            </li>
          {/each}
          {#if rows.length === 0}
            <li class="row none">No agent definition matches “{query}”.</li>
          {/if}
        </ul>
      </section>
      <p class="footnote">
        No versions: every message bit sends is built from the text as last
        saved. Editing a definition changes what running goals receive from
        their next message on.
      </p>
    {/if}
  </div>
</div>

<style>
  .page {
    --edge: 32px;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .head {
    padding: 28px var(--edge) 20px;
    border-bottom: 1px solid var(--border-muted);
  }
  .titles {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-width: 900px;
  }
  h1 {
    margin: 0;
    color: var(--text-base);
    font: 600 22px/28px var(--font-sans);
    letter-spacing: -0.01em;
  }
  .titles p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .titles .scope {
    color: var(--text-faint);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .body {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 16px;
    min-height: 0;
    padding: 20px var(--edge) 24px;
    overflow: auto;
  }
  .quiet {
    margin: 0;
    color: var(--text-faint);
    font-size: 13px;
  }
  .table {
    border: 1px solid var(--border-muted);
    border-radius: 10px;
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .row {
    display: grid;
    grid-template-columns: minmax(220px, 2.4fr) 1fr 1.6fr 1.3fr 0.8fr;
    gap: 16px;
    align-items: start;
    padding: 12px 16px;
    border-top: 1px solid var(--border-muted);
    color: var(--text-muted);
    font: 400 13px/18px var(--font-sans);
  }
  .row.header {
    border-top: none;
    color: var(--text-faint);
    font: 500 11px/16px var(--font-sans);
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .name {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .id {
    color: var(--text-base);
    font-size: 13px;
    font-weight: 500;
    text-decoration: none;
  }
  .id:hover {
    text-decoration: underline;
  }
  .id:focus-visible {
    border-radius: 3px;
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
  }
  .purpose {
    color: var(--text-faint);
    font-size: 12px;
  }
  .state {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .tools-row {
    display: flex;
    gap: 12px;
  }
  .search {
    width: 280px;
    max-width: 100%;
    padding: 6px 10px;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 13px/18px var(--font-sans);
  }
  .search:focus-visible {
    border-color: var(--border-focus);
    outline: 1px solid var(--border-focus);
  }
  .state-chip {
    align-self: flex-start;
    padding: 1px 8px;
    border: 1px solid var(--border-muted);
    border-radius: 999px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .state-chip.edited {
    color: var(--text-base);
  }
  .state-chip.changed {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
    font-weight: 500;
  }
  .state-chip.unreadable {
    border-color: var(--state-border-danger);
    background: var(--state-bg-danger);
    color: var(--state-fg-danger);
    font-weight: 500;
  }
  .row.none {
    display: block;
    color: var(--text-faint);
  }
  .state-note {
    color: var(--text-faint);
    font-size: 12px;
  }
  .edited {
    font-size: 12px;
    white-space: nowrap;
  }
  .footnote {
    max-width: 900px;
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/18px var(--font-sans);
  }
</style>
