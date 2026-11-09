<script lang="ts">
  /**
   * Target settings › Agents (A10 T2): the agent definitions — what bit sends each kind of
   * agent — as this target has them. A row opens the definition's editor (T3).
   *
   * **Custom challengers and workers** (goal-loop slices 4a, 5b, A10 T8/T9): New agent
   * definition always duplicates a definition of the role it is for — the built-in or a
   * custom — into `challenger-<slug>` or `worker-<slug>`; the role card chosen first fixes
   * the prefix and the tools. A custom is archived, never deleted, with the dialog listing
   * where it is used, and restored from the Active · Archived · All filter.
   *
   * **Focus after an action** (fix 1, M1): Archive and Restore move it to the row that took
   * the gone row's place (or the row's own new button, when the filter still shows it), or
   * to the filter when the list is left empty; Create to the new editor's heading; a slug
   * the server or the field refuses to the slug field (L9). Never to the page.
   *
   * **Hidden** (the operator's rule: never show an edit that changes nothing): the quota
   * probe, which arrives with quotas (slice 7); the server lists none.
   */
  import {
    customPrefix,
    definitionSlugProblem,
    type CustomDefinitionRole,
    type PromptTemplate,
  } from "@bit/contracts";
  import { builtInDefinition, roleSpec, templateChars } from "@bit/prompts";
  import { tick } from "svelte";

  import ArchiveDefinitionDialog from "../components/ArchiveDefinitionDialog.svelte";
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
  /** The role card chosen (A10 T9): it fixes the prefix and the tools. */
  let role = $state<CustomDefinitionRole>("challenger");
  let copyFrom = $state("challenger");
  let slug = $state("");
  let description = $state("");
  let prefix = $derived(customPrefix(role));
  let copySources = $derived(
    every.filter(
      (row) => row.role === role && !row.archived && row.state !== "unreadable",
    ),
  );
  /**
   * The opening the copy starts from (A10 T9's preview, slice 5b fix 1, L9): the source's as
   * this target has it — an edit or a custom's own — read when the source changes.
   */
  let sourceOpening = $state<PromptTemplate | undefined>(undefined);
  $effect(() => {
    if (!creating) return;
    const from = copyFrom;
    const target = app.viewTargetId;
    let current = true;
    sourceOpening = undefined;
    void app.client
      .agentDefinition(app.serverUrl, target, from)
      .then((call) => {
        if (!current) return;
        sourceOpening =
          call._tag === "Ok"
            ? (call.value.moments.opening ?? [])
            : (builtInDefinition(from)?.moments.find(
                (moment) => moment.moment === "opening",
              )?.builtIn ?? []);
      });
    return () => {
      current = false;
    };
  });
  /** The preview's words: the text parts, a block as its name. */
  const openingText = (template: PromptTemplate): string =>
    template
      .map((part) => (part.kind === "text" ? part.text : `[${part.block}]`))
      .join("\n");

  /** Another role card: copy from that role's built-in. */
  const chooseRole = (next: CustomDefinitionRole): void => {
    role = next;
    copyFrom = next;
  };
  /** A Create was pressed: an empty field now says what it needs. */
  let tried = $state(false);
  let slugProblem = $derived(
    slug === ""
      ? tried
        ? "Choose a name: lowercase letters, numbers and hyphens."
        : undefined
      : (definitionSlugProblem(slug) ??
          (every.some((row) => row.id === `${prefix}${slug}`)
            ? `${prefix}${slug} already exists. Choose another name.`
            : undefined)),
  );
  const openCreate = (as: CustomDefinitionRole = "challenger"): void => {
    role = as;
    copyFrom = as;
    slug = "";
    description = "";
    tried = false;
    prompts.createRefusal = undefined;
    creating = true;
  };
  // "New challenger definition…" from a chain editor: open the dialog once the index is in.
  $effect(() => {
    const requested = prompts.newDefinitionRequested;
    if (requested !== false && view !== undefined) {
      prompts.newDefinitionRequested = false;
      openCreate(requested);
    }
  });
  let slugField: HTMLInputElement | undefined = $state();
  let descriptionField: HTMLInputElement | undefined = $state();
  /**
   * Create, then the new editor's heading (M1). A slug the field refuses, or one the server
   * refuses, puts focus on the slug field (L9); an empty description, on the description.
   * Create is the form's submit button, so Enter in either field reaches this (fix 2, L-b).
   */
  const create = async (): Promise<void> => {
    tried = true;
    if (slug === "" || slugProblem !== undefined) {
      slugField?.focus();
      return;
    }
    if (description.trim() === "") {
      descriptionField?.focus();
      return;
    }
    const id = await prompts.createDefinition(app.viewTargetId, {
      role,
      slug,
      description,
      copyFrom,
    });
    if (id === undefined) {
      const problems = prompts.createRefusal?.problems ?? [];
      await tick();
      if (problems.some((problem) => problem.name === "slug"))
        slugField?.focus();
      else if (problems.length > 0) descriptionField?.focus();
      return;
    }
    creating = false;
    prompts.focusHeading = true;
    app.openTargetSettings("agents", id);
  };

  /* ── Archive (T8) ────────────────────────────────────────────────────── */

  let archiving = $state<
    | { readonly id: string; readonly version: number; readonly at: number }
    | undefined
  >(undefined);
  let filterGroup: HTMLElement | undefined = $state();

  /**
   * Where focus goes once row `id`, which stood at `at`, was archived or restored (M1). The
   * filter may still show it (All): its own new button, Restore or Archive. Otherwise the row
   * that took its place, the one before it when it was last, and the filter's current choice
   * when nothing is left.
   */
  const focusAfterRow = async (id: string, at: number): Promise<void> => {
    await tick();
    const kept = document.querySelector<HTMLElement>(
      `li[data-definition="${CSS.escape(id)}"] .state-actions button`,
    );
    if (kept !== null) {
      kept.focus();
      return;
    }
    const listed = [
      ...document.querySelectorAll<HTMLElement>("li[data-definition] .name a"),
    ];
    const next = listed[Math.min(at, listed.length - 1)];
    if (next !== undefined) next.focus();
    else
      filterGroup
        ?.querySelector<HTMLElement>('button[aria-pressed="true"]')
        ?.focus();
  };
  /** The dialog archived its definition: close it, then focus where the row was (M1). */
  const archived = (): void => {
    const done = archiving;
    archiving = undefined;
    if (done !== undefined) void focusAfterRow(done.id, done.at);
  };
  const restore = async (
    id: string,
    version: number,
    at: number,
  ): Promise<void> => {
    await prompts.archiveDefinition(app.viewTargetId, id, version, false);
    await focusAfterRow(id, at);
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
        <div
          class="filter"
          role="group"
          aria-label="Show"
          bind:this={filterGroup}
        >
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
        <Button variant="primary" size="sm" onclick={() => openCreate()}
          >New agent definition</Button
        >
      </div>
      <p class="quiet">Custom definitions are challengers or workers only.</p>
      <section class="table" aria-label="Agent definitions">
        <div class="row header" role="presentation">
          <span>Name</span>
          <span>Role</span>
          <span>State</span>
          <span>Used by</span>
          <span>Edited</span>
        </div>
        <ul>
          {#each rows as row, at (row.id)}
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
                        ariaLabel={`Restore ${row.id}`}
                        loading={prompts.indexBusy ===
                          itemKeyOf("definition", row.id)}
                        disabled={prompts.indexBusy !== ""}
                        onclick={() => void restore(row.id, row.version, at)}
                        >Restore</Button
                      >
                    {:else}
                      <Button
                        size="sm"
                        variant="quiet"
                        ariaLabel={`Archive ${row.id}`}
                        disabled={prompts.indexBusy !== ""}
                        onclick={() =>
                          (archiving = {
                            id: row.id,
                            version: row.version,
                            at,
                          })}>Archive</Button
                      >
                    {/if}
                  </span>
                {/if}
                {#if row.state === "unreadable" && row.custom}
                  <!-- A custom has no built-in text to reset to (slice 5b fix 1, L4). -->
                  <span class="state-note"
                    >This target's stored text for it can't be read by this
                    build, so its messages are refused. Open it and save its
                    text again, or archive it.</span
                  >
                {:else if row.state === "unreadable"}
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
                      ariaLabel={`Reset ${row.id} to built-in`}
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
                      ariaLabel={`Use bit's new text for ${row.id}`}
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
  <Modal
    title="New agent definition"
    maxHeight={860}
    onclose={() => (creating = false)}
  >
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
          Every new definition starts as a copy of a challenger or worker. Opens
          in the editor once created.
        </p>
        <!-- A10 T9: the two cards side by side, the role's tools in one line under them. -->
        <fieldset class="field roles">
          <legend class="label">Duplicate</legend>
          <div class="cards">
            {#each ["challenger", "worker"] as const as each (each)}
              {@const builtIn = every.find((row) => row.id === each)}
              <label class={["role-card", role === each && "on"]}>
                <input
                  type="radio"
                  name="new-definition-role"
                  value={each}
                  checked={role === each}
                  onchange={() => chooseRole(each)}
                />
                <span
                  ><strong class="mono">{each}</strong>
                  <span class="quiet"
                    >Built-in {roleSpec(
                      each,
                    ).label.toLowerCase()}{builtIn?.editedAt == null
                      ? ""
                      : ` · edited ${dayLabel(builtIn.editedAt)}`}</span
                  ></span
                >
              </label>
            {/each}
          </div>
          <span class="quiet tools-line"
            >The role sets the tools — <span class="mono"
              >{roleSpec(role).tools.join(", ")}</span
            > — and can't be changed later.</span
          >
        </fieldset>
        <label class="field">
          <span class="label">Copy the prompt from</span>
          <select bind:value={copyFrom}>
            {#each copySources as source (source.id)}
              <option value={source.id}>{source.id}</option>
            {/each}
          </select>
          <span class="quiet">The built-in, or any custom {role}.</span>
        </label>
        <label class="field">
          <span class="label">Name</span>
          <span class="slug">
            <span class="prefix mono">{prefix}</span>
            <input
              id="new-definition-slug"
              bind:this={slugField}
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
              `Lowercase letters, numbers and hyphens. Saved as ${prefix}${slug === "" ? "…" : `${slug}.`}`}</span
          >
        </label>
        <label class="field">
          <span class="label">Description</span>
          <input
            id="new-definition-description"
            bind:this={descriptionField}
            aria-describedby="description-hint"
            aria-invalid={tried && description.trim() === ""}
            bind:value={description}
          />
          <span
            id="description-hint"
            class={["quiet", tried && description.trim() === "" && "bad"]}
            >{tried && description.trim() === ""
              ? "Write a one-line description: it is shown under the name in lists and pickers."
              : "One line, in plain English. Shown under the name in lists and pickers."}</span
          >
        </label>
        <!-- A10 T9: what the copy starts from — the source's opening, as this target has it. -->
        <div class="field">
          <span class="label">Opening message</span>
          <div class="opening-preview" aria-live="polite">
            {#if sourceOpening === undefined}
              <p class="quiet">Reading {copyFrom}'s opening…</p>
            {:else}
              <p class="opening-text">{openingText(sourceOpening)}</p>
              <p class="quiet mono">
                {templateChars(sourceOpening).toLocaleString("en-US")} characters
                ·
                {sourceOpening.filter((part) => part.kind === "block").length} locked
                block{sourceOpening.filter((part) => part.kind === "block")
                  .length === 1
                  ? ""
                  : "s"} · copied, then yours to edit
              </p>
            {/if}
          </div>
        </div>
        {#if prompts.createRefusal !== undefined}
          <p class="bad" role="alert">{prompts.createRefusal.detail}</p>
        {/if}
      </form>
    {/snippet}
    {#snippet footer()}
      <Button variant="quiet" onclick={() => (creating = false)}>Cancel</Button>
      <!--
        The form's submit button (fix 2, L-b), so Enter in a field submits. Never disabled:
        a press with a problem puts focus on the field that has it (L9), which a disabled
        button would make unreachable from the keyboard.
      -->
      <Button
        variant="primary"
        type="submit"
        form="new-definition"
        loading={prompts.creating}>Create</Button
      >
    {/snippet}
  </Modal>
{/if}

{#if archiving !== undefined}
  <ArchiveDefinitionDialog
    {app}
    id={archiving.id}
    version={archiving.version}
    oncancel={() => (archiving = undefined)}
    ondone={archived}
  />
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
    container: agents / inline-size;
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
  /*
   * M2: at 1024 px the table has about 513 px, less than five columns need. Below 640 px the
   * name takes its own line and the four facts sit under it, so nothing pushes the page
   * sideways.
   */
  @container agents (max-width: 640px) {
    .row {
      grid-template-columns:
        minmax(0, 1fr) minmax(0, 1.4fr) minmax(0, 1.2fr)
        minmax(0, 0.9fr);
      gap: 6px 12px;
    }
    .row > .name,
    .row.header > span:first-child {
      grid-column: 1 / -1;
    }
    .edited {
      white-space: normal;
    }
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
  /*
   * M2: at 1024 px the row has about 577 px. The filter sizes to its content and never
   * shrinks or clips; the search gives way first (down to 160 px), and below that the row
   * wraps rather than pushing the page sideways.
   */
  .tools-row {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
  }
  .search {
    flex: 1 1 160px;
    width: 280px;
    min-width: 160px;
    max-width: 280px;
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
    white-space: nowrap;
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
    flex: none;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
  }
  .seg {
    flex: none;
    padding: 5px 10px;
    white-space: nowrap;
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
    /* Tight enough that T9 fits a 1024×768 window too (slice 5b fix 1, L9). */
    gap: 8px;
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
  .roles {
    margin: 0;
    padding: 0;
    border: 0;
  }
  .cards {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .tools-line {
    overflow-wrap: anywhere;
  }
  .opening-preview {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    background: var(--bg-layer-01);
  }
  .opening-preview p {
    margin: 0;
  }
  /* The start of the copy, three lines of it: the editor shows the rest. */
  .opening-text {
    display: -webkit-box;
    overflow: hidden;
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
    white-space: pre-line;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
  }
  .roles legend {
    padding: 0 0 4px;
  }
  .role-card {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    padding: 8px 10px;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    font-size: 12px;
    cursor: pointer;
  }
  .role-card.on {
    border-color: var(--border-focus);
  }
  .role-card > span {
    display: flex;
    flex-direction: column;
    gap: 2px;
    overflow-wrap: anywhere;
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
