<script lang="ts">
  /**
   * Target settings › Agents (A10 T2): the agent definitions — what bit sends each kind of
   * agent — as this target has them. A row opens the definition's editor (T3).
   *
   * **Custom challengers** (goal-loop slice 4a, A10 T8/T9): New agent definition always
   * duplicates a challenger — the built-in or a custom — into `challenger-<slug>`; a custom
   * is archived, never deleted, with the dialog listing where it is used, and restored from
   * the Active · Archived · All filter. Worker customs arrive with slice 5, so the dialog
   * offers the challenger card only.
   *
   * **Hidden** (the operator's rule: never show an edit that changes nothing): the quota
   * probe, which arrives with quotas (slice 7); the server lists none.
   */
  import {
    CHALLENGER_PREFIX,
    definitionSlugProblem,
    type DefinitionUse,
  } from "@bit/contracts";
  import { builtInDefinition, roleSpec } from "@bit/prompts";
  import { tick } from "svelte";

  import Modal from "../components/Modal.svelte";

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
  /** Active · Archived · All (A10 T2): archived customs are hidden by default. */
  let filter = $state<"active" | "archived" | "all">("active");
  let every = $derived(
    (view?.definitions ?? []).filter(
      // Hidden until the slice named on its built-in (the challenger: slice 4). The server
      // does not list it either; this is the belt to that brace.
      (row) => builtInDefinition(row.id)?.hiddenUntil === undefined,
    ),
  );
  let counts = $derived({
    active: every.filter((row) => !row.archived).length,
    archived: every.filter((row) => row.archived).length,
    all: every.length,
  });
  let all = $derived(
    every.filter((row) =>
      filter === "all"
        ? true
        : filter === "archived"
          ? row.archived
          : !row.archived,
    ),
  );

  /* ── New agent definition (T9) ───────────────────────────────────────── */

  let creating = $state(false);
  let copyFrom = $state("challenger");
  let slug = $state("");
  let description = $state("");
  let copySources = $derived(
    every.filter(
      (row) =>
        row.role === "challenger" &&
        !row.archived &&
        row.state !== "unreadable",
    ),
  );
  let slugProblem = $derived(
    slug === ""
      ? undefined
      : (definitionSlugProblem(slug) ??
          (every.some((row) => row.id === `${CHALLENGER_PREFIX}${slug}`)
            ? `${CHALLENGER_PREFIX}${slug} already exists. Choose another name.`
            : undefined)),
  );
  const openCreate = (): void => {
    copyFrom = "challenger";
    slug = "";
    description = "";
    prompts.createRefusal = undefined;
    creating = true;
  };
  // "New challenger definition…" from a chain editor: open the dialog once the index is in.
  $effect(() => {
    if (prompts.newDefinitionRequested && view !== undefined) {
      prompts.newDefinitionRequested = false;
      openCreate();
    }
  });
  const create = async (): Promise<void> => {
    const id = await prompts.createDefinition(app.viewTargetId, {
      role: "challenger",
      slug,
      description,
      copyFrom,
    });
    if (id === undefined) return;
    creating = false;
    app.openTargetSettings("agents", id);
  };

  /* ── Archive (T8) ────────────────────────────────────────────────────── */

  let archiving = $state<
    { readonly id: string; readonly version: number } | undefined
  >(undefined);
  let uses = $state<readonly DefinitionUse[] | undefined>(undefined);
  let usesFailed = $state(false);
  const openArchive = async (id: string, version: number): Promise<void> => {
    archiving = { id, version };
    uses = undefined;
    usesFailed = false;
    const read = await prompts.definitionUsage(app.viewTargetId, id);
    if (archiving?.id !== id) return;
    if (read === undefined) usesFailed = true;
    else uses = read;
  };
  const archive = async (): Promise<void> => {
    if (archiving === undefined) return;
    const done = await prompts.archiveDefinition(
      app.viewTargetId,
      archiving.id,
      archiving.version,
      true,
    );
    if (done) archiving = undefined;
  };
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
        <div class="filter" role="group" aria-label="Show">
          {#each [["active", "Active"], ["archived", "Archived"], ["all", "All"]] as const as [value, label] (value)}
            <button
              type="button"
              class={["seg", filter === value && "on"]}
              aria-pressed={filter === value}
              onclick={() => (filter = value)}
              >{label} <span class="count">{counts[value]}</span></button
            >
          {/each}
        </div>
        <input
          class="search"
          type="search"
          aria-label="Search agents"
          placeholder="Search agents"
          value={query}
          oninput={(event) => (query = event.currentTarget.value)}
        />
        <span class="spacer"></span>
        <Button variant="primary" size="sm" onclick={openCreate}
          >New agent definition</Button
        >
      </div>
      <p class="quiet">Custom definitions are challengers only, for now.</p>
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
                <span
                  class={[
                    "state-chip",
                    row.custom
                      ? row.archived
                        ? "archived"
                        : "custom"
                      : row.state,
                  ]}
                  >{row.custom
                    ? row.archived
                      ? "Archived"
                      : "Custom"
                    : promptStateLabel(row.state)}</span
                >
                {#if row.custom}
                  <span class="state-actions">
                    {#if row.archived}
                      <Button
                        size="sm"
                        variant="outline"
                        loading={prompts.indexBusy ===
                          itemKeyOf("definition", row.id)}
                        disabled={prompts.indexBusy !== ""}
                        onclick={() =>
                          void prompts.archiveDefinition(
                            app.viewTargetId,
                            row.id,
                            row.version,
                            false,
                          )}>Restore</Button
                      >
                    {:else}
                      <Button
                        size="sm"
                        variant="quiet"
                        disabled={prompts.indexBusy !== ""}
                        onclick={() => void openArchive(row.id, row.version)}
                        >Archive</Button
                      >
                    {/if}
                  </span>
                {/if}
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

{#if creating}
  <Modal title="New agent definition" onclose={() => (creating = false)}>
    {#snippet body()}
      <form
        class="dialog"
        id="new-definition"
        onsubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <p class="quiet">
          Every new definition starts as a copy of a challenger, so it starts
          with every locked block and a prompt known to work. It opens in the
          editor once created.
        </p>
        <div class="field">
          <span class="label">Role</span>
          <span class="role-card"
            ><strong>Challenger</strong> · tools: {roleSpec(
              "challenger",
            ).tools.join(", ")} · the role sets the tools and can't be changed later</span
          >
        </div>
        <label class="field">
          <span class="label">Copy the prompt from</span>
          <select bind:value={copyFrom}>
            {#each copySources as source (source.id)}
              <option value={source.id}>{source.id}</option>
            {/each}
          </select>
          <span class="quiet">The built-in, or any custom challenger.</span>
        </label>
        <label class="field">
          <span class="label">Name</span>
          <span class="slug">
            <span class="prefix mono">{CHALLENGER_PREFIX}</span>
            <input
              id="new-definition-slug"
              class="mono"
              aria-describedby="slug-hint"
              aria-invalid={slugProblem !== undefined}
              bind:value={slug}
            />
          </span>
          <span
            id="slug-hint"
            class={["quiet", slugProblem !== undefined && "bad"]}
            >{slugProblem ??
              `Lowercase letters, numbers and hyphens. Saved as ${CHALLENGER_PREFIX}${slug || "…"}.`}</span
          >
        </label>
        <label class="field">
          <span class="label">Description</span>
          <input id="new-definition-description" bind:value={description} />
          <span class="quiet"
            >One line, in plain English. Shown under the name in lists and
            pickers.</span
          >
        </label>
        {#if prompts.createRefusal !== undefined}
          <p class="bad" role="alert">{prompts.createRefusal.detail}</p>
        {/if}
      </form>
    {/snippet}
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (creating = false)}>Cancel</Button>
      <Button
        variant="primary"
        loading={prompts.creating}
        disabled={slug === "" ||
          slugProblem !== undefined ||
          description.trim() === ""}
        onclick={() => void create()}>Create</Button
      >
    {/snippet}
  </Modal>
{/if}

{#if archiving !== undefined}
  <Modal
    title={`Archive ${archiving.id}?`}
    onclose={() => (archiving = undefined)}
  >
    {#snippet body()}
      <div class="dialog">
        {#if uses === undefined && !usesFailed}
          <p class="quiet" role="status">Reading where it is used…</p>
        {:else if usesFailed}
          <p class="quiet">
            Where it is used could not be read. Archiving still keeps it running
            wherever it is already used.
          </p>
        {:else if uses !== undefined && uses.length === 0}
          <p>
            Nothing uses it. Archive hides it from pickers; Restore brings it
            back.
          </p>
        {:else if uses !== undefined}
          <p>
            It disappears from pickers and new chains. It keeps running where it
            is already used, and can be restored from Agents › Archived.
          </p>
          <ul class="uses">
            {#each uses as use, index (index)}
              <li>
                <strong
                  >{use.kind === "defaults" ? "Goal defaults" : "Goal"}</strong
                >
                {#if use.goalTitle !== null}<span class="quiet">
                    {use.goalTitle}</span
                  >{/if}
                — {use.position}{use.running ? " · running" : ""}
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/snippet}
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (archiving = undefined)}
        >Cancel</Button
      >
      <Button
        variant="danger"
        loading={prompts.indexBusy !== ""}
        onclick={() => void archive()}>Archive</Button
      >
    {/snippet}
  </Modal>
{/if}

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
  .filter {
    display: inline-flex;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    overflow: hidden;
  }
  .seg {
    padding: 5px 10px;
    border: none;
    background: none;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    cursor: pointer;
  }
  .seg.on {
    background: var(--bg-layer-02);
    color: var(--text-base);
    font-weight: 500;
  }
  .seg:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .count {
    color: var(--text-faint);
  }
  .spacer {
    flex: 1;
  }
  .state-chip.custom {
    color: var(--text-base);
  }
  .state-chip.archived {
    border-style: dashed;
    color: var(--text-faint);
  }
  .dialog {
    display: flex;
    flex-direction: column;
    gap: 12px;
    font: 400 13px/19px var(--font-sans);
  }
  .dialog p {
    margin: 0;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .label {
    color: var(--text-base);
    font-weight: 500;
  }
  .role-card {
    padding: 8px 10px;
    border: 1px solid var(--border-focus);
    border-radius: 6px;
    font-size: 12px;
  }
  .field input,
  .field select {
    padding: 6px 8px;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    background: var(--bg-base);
    color: var(--text-base);
    font: inherit;
  }
  .slug {
    display: flex;
    align-items: stretch;
  }
  .slug .prefix {
    padding: 6px 8px;
    border: 1px solid var(--border-muted);
    border-right: none;
    border-radius: 6px 0 0 6px;
    background: var(--bg-layer-02);
    color: var(--text-muted);
  }
  .slug input {
    flex: 1;
    border-radius: 0 6px 6px 0;
  }
  .bad {
    color: var(--state-fg-danger);
  }
  .uses {
    margin: 0;
    padding-left: 18px;
  }
  .footnote {
    max-width: 900px;
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/18px var(--font-sans);
  }
</style>
