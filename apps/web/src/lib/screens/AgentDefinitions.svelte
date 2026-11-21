<script lang="ts">
  /**
   * Target settings › Agents (goal port slice F): the folder this target reads its agent
   * definition files from, and the agents bit last loaded from it.
   *
   * Each `*.md` file in the folder is one agent: front matter `name`, `role`, `description`,
   * and the body is its persona. Its tools and credential are its role's, never the file's,
   * and its model is the pill's. **Refresh is the only read**: bit keeps the set loaded here
   * and every session starts from it, so an agent editing a file in the folder changes
   * nothing until Refresh. Changing the path loads the new folder the same way.
   *
   * A file that is not an agent — bad front matter, an unknown role, a name another file
   * uses — is listed under the field with why, and not offered. A folder bit cannot read is
   * said beside the field, and the last loaded set stays.
   */
  import { ROLES, roleSpec } from "@bit/prompts";

  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let folderState = $derived(app.agentFolder);
  let view = $derived(
    folderState.targetId === app.viewTargetId ? folderState.view : undefined,
  );
  /** The path being typed; `undefined` while it follows the server's. */
  let typed = $state<string | undefined>(undefined);
  let path = $derived(typed ?? view?.folder ?? "");
  let changed = $derived(view !== undefined && path.trim() !== view.folder);
  const fieldId = $props.id();

  let byRole = $derived(
    ROLES.map((role) => ({
      role,
      agents: (view?.agents ?? []).filter((agent) => agent.role === role.id),
    })),
  );

  const loadedLine = (at: number | null): string =>
    at === null
      ? "Not loaded yet."
      : `Loaded ${new Date(at).toLocaleString(undefined, {
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        })}.`;

  const save = async () => {
    await folderState.setFolder(path.trim());
    typed = undefined;
  };

  /** "an importer", "a worker": the role's name with its article. */
  const withArticle = (word: string): string =>
    `${/^[aeiou]/u.test(word) ? "an" : "a"} ${word}`;
</script>

<div class="page">
  <header class="head">
    <div class="titles">
      <h1>Agents</h1>
      <p>
        The agents {app.selected?.name ?? "this target"} runs: one Markdown file each,
        read from a folder only when you press Refresh.
      </p>
    </div>
  </header>

  <div class="body">
    {#if view === undefined}
      {#if folderState.readState === "failed"}
        <Banner tone="danger">{folderState.detail}</Banner>
        <Button onclick={() => void folderState.load(app.viewTargetId)}>
          Try again
        </Button>
      {:else}
        <p class="quiet" role="status">Reading this target's agents…</p>
      {/if}
    {:else}
      <section class="folder" aria-labelledby="{fieldId}-label">
        <label id="{fieldId}-label" for="{fieldId}-path" class="label">
          Agent definitions folder
        </label>
        <div class="row">
          <input
            id="{fieldId}-path"
            class="path"
            type="text"
            spellcheck="false"
            autocomplete="off"
            value={path}
            aria-describedby="{fieldId}-help"
            aria-invalid={view.error !== null}
            oninput={(event) => (typed = event.currentTarget.value)}
            onkeydown={(event) => {
              if (event.key === "Enter" && changed) void save();
            }}
          />
          {#if changed}
            <Button
              size="sm"
              variant="primary"
              loading={folderState.busy}
              disabled={path.trim() === ""}
              onclick={() => void save()}
            >
              Load this folder
            </Button>
            <Button
              size="sm"
              variant="quiet"
              disabled={folderState.busy}
              onclick={() => (typed = undefined)}
            >
              Cancel
            </Button>
          {:else}
            <Button
              size="sm"
              variant="outline"
              loading={folderState.busy}
              title="Read the folder again: the only time bit reads it"
              onclick={() => void folderState.refresh()}
            >
              Refresh
            </Button>
          {/if}
        </div>
        <p id="{fieldId}-help" class="help">
          {loadedLine(view.loadedAt)} Any absolute folder: keep your real definitions
          in one git-tracked folder and point each target at it.
          {#if view.folder !== view.defaultFolder}
            This target's own folder is <span class="mono"
              >{view.defaultFolder}</span
            >.
          {/if}
        </p>
        {#if view.error !== null}
          <p class="error" role="alert">{view.error}</p>
        {/if}
        {#if folderState.detail !== ""}
          <p class="error" role="alert">{folderState.detail}</p>
        {/if}
        {#if view.problems.length > 0}
          <div class="problems">
            <p class="problems-head">
              {view.problems.length === 1
                ? "1 file is not offered"
                : `${String(view.problems.length)} files are not offered`}
            </p>
            <ul>
              {#each view.problems as problem (problem.file + problem.problem)}
                <li>
                  <span class="mono file">{problem.file}</span>
                  <span class="why">{problem.problem}</span>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
      </section>

      <section class="agents" aria-label="Loaded agents">
        {#each byRole as group (group.role.id)}
          <div class="role">
            <h2>
              {roleSpec(group.role.id).label}
              <span class="count">{group.agents.length}</span>
            </h2>
            {#if group.agents.length === 0}
              <p class="none">
                None loaded. Sessions that need {withArticle(
                  roleSpec(group.role.id).label.toLowerCase(),
                )} are refused by name until one is.
              </p>
            {:else}
              <ul>
                {#each group.agents as agent (agent.name)}
                  <li class="agent">
                    <span class="name mono">{agent.name}</span>
                    <span class="description">{agent.description}</span>
                    <span class="file mono">{agent.file}</span>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        {/each}
        <p class="quiet">
          What an agent may do — its tools and its credential — comes from its
          role, never from its file; its model is the pill's.
        </p>
      </section>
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
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 24px;
    padding: 28px var(--edge) 20px;
    border-bottom: 1px solid var(--border-muted);
  }
  .titles {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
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
  .body {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 24px;
    min-height: 0;
    padding: 20px var(--edge) 24px;
    overflow: auto;
  }
  .quiet {
    margin: 0;
    color: var(--text-faint);
    font-size: 13px;
  }
  .folder {
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-width: 900px;
  }
  .label {
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .path {
    flex: 1;
    min-width: 0;
    height: 32px;
    padding: 0 10px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 13px/1 var(--font-mono);
  }
  .path[aria-invalid="true"] {
    border-color: var(--border-danger, var(--border-strong));
  }
  .help {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .error {
    margin: 0;
    color: var(--text-danger, var(--text-base));
    font: 500 12px/18px var(--font-sans);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .problems {
    padding: 10px 12px;
    border: 1px solid var(--border-muted);
    border-radius: 8px;
  }
  .problems-head {
    margin: 0 0 6px;
    color: var(--text-base);
    font: 600 12px/16px var(--font-sans);
  }
  .problems ul,
  .agents ul {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .problems li {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 10px;
    font: 400 12px/18px var(--font-sans);
  }
  .problems .file {
    color: var(--text-base);
  }
  .problems .why {
    color: var(--text-muted);
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .agents {
    display: flex;
    flex-direction: column;
    gap: 18px;
    max-width: 900px;
  }
  .role h2 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 8px;
    color: var(--text-base);
    font: 600 14px/20px var(--font-sans);
  }
  .count {
    color: var(--text-faint);
    font: 400 12px/1 var(--font-mono);
  }
  .none {
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/18px var(--font-sans);
  }
  .agent {
    display: grid;
    grid-template-columns: minmax(120px, 200px) 1fr auto;
    align-items: baseline;
    gap: 12px;
    padding: 8px 10px;
    border: 1px solid var(--border-muted);
    border-radius: 8px;
  }
  .agent .name {
    color: var(--text-base);
    font-size: 13px;
    overflow-wrap: anywhere;
  }
  .agent .description {
    min-width: 0;
    color: var(--text-muted);
    font: 400 13px/18px var(--font-sans);
  }
  .agent .file {
    color: var(--text-faint);
    font-size: 12px;
  }
</style>
