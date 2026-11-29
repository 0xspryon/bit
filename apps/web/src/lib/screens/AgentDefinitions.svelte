<script lang="ts">
  /**
   * Target settings › Agents (A10 T2–T4, T7, T8; bug-forge D): the folder this target reads
   * its agent definition files from, and the definitions bit holds from it.
   *
   * Each `*.md` file in the folder's `agents/` is one definition: front matter `name`,
   * `role`, `description`, and the body — the agent's standing instructions, its system
   * prompt. Each scan (10 s after launch, and Refresh) copies every file into bit's database
   * and **sessions run from the stored copy**. Nothing is authored here: the one action is
   * Delete…, and it is offered only once a definition's file is missing — bit never deletes
   * a file (the operator's decision). While the file is in the folder the row menu's Delete…
   * is disabled, with the hint to remove the file first (A10's updated T2). A file that is
   * there but broken or unreadable is not missing: its agent is "not offered", keeps running
   * on its stored text, and cannot be deleted (fix 1, M1). A row opens the definition
   * read-only (T5).
   *
   * - **Status line** (T2/T3): when bit last looked, and what moved since the scan before —
   *   new (solid dot), changed (ring), and the warnings: file missing, name claimed twice,
   *   not offered. While a scan runs the button is "Checking…" and the list stays as it was.
   * - **A folder bit cannot read** keeps its last list and says so in warning (T3).
   * - **Add a definition** opens the help panel (T8): help, not a form.
   *
   * Hidden: Quotas and Briefs (phase E) are not in the settings nav.
   */
  import {
    AGENT_DELETE_DISABLED_HINT,
    type AgentFolderView,
    type LoadedAgentView,
  } from "@bit/contracts";
  import { ROLES, builtInAgent } from "@bit/prompts";

  import { dayText, fullDateText } from "../dates";
  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import AgentHelpPanel from "../components/AgentHelpPanel.svelte";
  import AgentMarks from "../components/AgentMarks.svelte";
  import MenuButton from "../components/MenuButton.svelte";
  import {
    IconCheck,
    IconCopy,
    IconEllipsisH,
    IconEye,
    IconFile,
    IconFolder,
    IconInfoCircle,
    IconLock,
    IconTrash,
    IconWarning,
  } from "../icons";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let folderState = $derived(app.agentFolder);
  let view = $derived<AgentFolderView | undefined>(
    folderState.targetId === app.viewTargetId ? folderState.view : undefined,
  );
  /** The path being typed; `undefined` while it follows the server's. */
  let typed = $state<string | undefined>(undefined);
  let path = $derived(typed ?? view?.folder ?? "");
  let changed = $derived(view !== undefined && path.trim() !== view.folder);
  let checking = $derived(folderState.busy || view?.scanning === true);
  let helpOpen = $state(false);
  const fieldId = $props.id();
  const targetName = $derived(app.selected?.name ?? app.viewTargetId);

  let byRole = $derived(
    ROLES.map((role) => ({
      role,
      // bit's default-named definition first, then the rest by name (A10 T2's order).
      agents: (view?.agents ?? [])
        .filter((agent) => agent.role === role.id)
        .toSorted(
          (a, b) =>
            Number(builtInAgent(b.name) !== undefined) -
              Number(builtInAgent(a.name) !== undefined) ||
            a.name.localeCompare(b.name),
        ),
    })),
  );
  let empty = $derived(view !== undefined && view.agents.length === 0);

  /** Refresh: the path as typed, when it changed; the same folder again, when not. */
  const refresh = async () => {
    if (checking) return;
    if (changed && path.trim() !== "") {
      await folderState.setFolder(path.trim());
      if (folderState.detail === "") typed = undefined;
    } else await folderState.refresh();
  };

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => undefined);
  };

  const fileOf = (agent: LoadedAgentView): string =>
    view === undefined ? agent.file : `${view.agentsFolder}/${agent.file}`;

  const LABEL_TITLES: Record<LoadedAgentView["label"], string> = {
    default: "One of bit's defaults; the file matches bit's default text",
    edited:
      "One of bit's default names; the file differs from bit's default text",
    custom: "A definition you added",
  };

  /** Open, Copy file path, then Delete… — disabled, with why, unless the file is missing. */
  const rowMenu = (agent: LoadedAgentView) => {
    const missing = agent.state === "file_missing";
    return [
      { id: "open", label: "Open definition" },
      { id: "copy", label: "Copy file path", separator: true },
      {
        id: "delete",
        label: "Delete…",
        disabled: !missing,
        ...(missing
          ? {}
          : {
              hint: AGENT_DELETE_DISABLED_HINT,
              title: AGENT_DELETE_DISABLED_HINT,
            }),
      },
    ];
  };

  /** Why a file that is still in the folder is not offered: its line in the problems. */
  const notOfferedWhy = (agent: LoadedAgentView): string =>
    view?.problems.find((problem) => problem.file === agent.file)?.problem ??
    "it is not offered";

  const pick = (agent: LoadedAgentView, id: string) => {
    if (id === "open") app.openAgent(agent.name);
    else if (id === "copy") copy(fileOf(agent));
    else if (id === "delete") void folderState.askDelete(agent.name);
  };

  /** "an importer", "a worker": the role's name with its article. */
  const withArticle = (word: string): string =>
    `${/^[aeiou]/u.test(word) ? "an" : "a"} ${word}`;

  /** Names already held, for the help panel's check. */
  let names = $derived(
    new Set((view?.agents ?? []).map((agent) => agent.name)),
  );
</script>

<div class="page">
  <header class="head">
    <div class="titles">
      <h1>Agents</h1>
      <p class="lead">
        Each agent's standing instructions: bit appends the file's body, with
        its role's rules, to the harness's own system prompt; the task comes
        separately, read with read_task. Edit or add files in the folder below
        in your own editor, then Refresh.
      </p>
      <p class="faint">
        The folder is a setting of {targetName}. Point other targets at the same
        folder to share its definitions. Delete in bit never touches files, so a
        shared folder stays safe.
      </p>
    </div>
    <button
      type="button"
      class="outline-btn"
      aria-expanded={helpOpen}
      onclick={() => (helpOpen = true)}
    >
      <IconFile width="13" height="13" />Add a definition
    </button>
  </header>

  {#if view === undefined}
    <div class="body">
      {#if folderState.readState === "failed"}
        <Banner tone="danger">{folderState.detail}</Banner>
        <Button onclick={() => void folderState.load(app.viewTargetId)}>
          Try again
        </Button>
      {:else}
        <p class="quiet" role="status">Reading this target's agents…</p>
      {/if}
    </div>
  {:else}
    <div class="folder-wrap">
      <section class="folder" aria-labelledby="{fieldId}-label">
        <div class="folder-head">
          <label id="{fieldId}-label" for="{fieldId}-path" class="label">
            Agent definitions folder
          </label>
          <span class="faint small"
            >Every <span class="mono">.md</span> file in it is one definition</span
          >
        </div>
        <div class="field-row">
          <div class="field" class:invalid={view.error !== null}>
            <IconFolder width="14" height="14" class="field-icon" />
            <input
              id="{fieldId}-path"
              type="text"
              spellcheck="false"
              autocomplete="off"
              placeholder="Absolute path to a folder"
              aria-label="Agent definitions folder"
              value={path}
              oninput={(event) => (typed = event.currentTarget.value)}
              onkeydown={(event) => {
                if (event.key === "Enter") void refresh();
                if (event.key === "Escape") typed = undefined;
              }}
            />
          </div>
          {#if checking}
            <button
              type="button"
              class="refresh busy"
              disabled
              aria-busy="true"
            >
              <span class="spin" aria-hidden="true"></span>Checking…
            </button>
          {:else}
            <button
              type="button"
              class="refresh"
              title={changed
                ? "Scan this folder: it becomes this target's folder"
                : "Scan the folder again: bit reads it 10 s after launch and when you press Refresh"}
              onclick={() => void refresh()}
            >
              <svg
                aria-hidden="true"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.75"
                stroke-linecap="round"
                stroke-linejoin="round"
                ><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" /><path
                  d="M21 3v5h-5"
                /><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" /><path
                  d="M3 21v-5h5"
                /></svg
              >Refresh
            </button>
          {/if}
        </div>

        {#if checking}
          <div class="status" role="status">
            <span class="status-left">
              <span class="spin small-spin" aria-hidden="true"></span>
              <span class="base">Checking the folder…</span>
              <span class="faint"
                >· the list below stays in use until it ends</span
              >
            </span>
          </div>
        {:else if empty && view.loadedAt === null}
          <div class="status" role="status">
            <span class="status-left">
              <span class="muted"
                >bit has no agent definitions for {targetName} yet</span
              >
            </span>
          </div>
          <p class="explain">
            Type or paste an absolute path, then Refresh. If the folder has no <span
              class="mono">.md</span
            >
            files, the scan writes bit's five default definitions into it — on any
            scan, not only the first. A folder holding any
            <span class="mono">.md</span> file is never seeded.
          </p>
        {:else}
          <div class="status" role="status">
            <span class="status-left">
              {#if view.error !== null}
                <IconWarning width="12" height="12" class="warn-icon" />
                <span class="warn"
                  >Can't read <span class="mono">{view.folder}</span></span
                >
                <span class="faint"
                  >· {view.loadedAt === null
                    ? "no definitions loaded yet"
                    : `using the definitions loaded ${dayText(view.loadedAt)}`}</span
                >
              {:else if view.seeded !== null}
                <IconCheck width="12" height="12" class="ok-icon" />
                <span class="base"
                  >Seeded {view.seeded.count} default definitions into
                  <span class="mono">{view.agentsFolder}</span>
                  ·
                  <span title={fullDateText(view.seeded.at)}
                    >{dayText(view.seeded.at)}</span
                  ></span
                >
              {:else if view.loadedAt !== null}
                <span class="base" title={fullDateText(view.loadedAt)}
                  >Loaded {dayText(view.loadedAt)}</span
                >
                <span class="faint"
                  >· checked automatically 10 s after launch</span
                >
              {/if}
            </span>
            <span class="chips">
              <span class="faint">Since the last scan</span>
              {#if view.summary.new > 0}
                <span class="chip solid"
                  ><span class="dot" aria-hidden="true"></span>{view.summary
                    .new} new</span
                >
              {/if}
              {#if view.summary.changed > 0}
                <span class="chip ring"
                  ><span class="ring-dot" aria-hidden="true"></span>{view
                    .summary.changed} changed</span
                >
              {/if}
              {#if view.summary.fileMissing > 0}
                <span class="chip warning"
                  ><IconWarning width="11" height="11" />{view.summary
                    .fileMissing}
                  {view.summary.fileMissing === 1 ? "file" : "files"} missing</span
                >
              {/if}
              {#if view.summary.claimedTwice > 0}
                <span class="chip warning"
                  ><IconWarning width="11" height="11" />{view.summary
                    .claimedTwice}
                  {view.summary.claimedTwice === 1 ? "name" : "names"} claimed twice</span
                >
              {/if}
              {#if view.summary.notOffered > 0}
                <span class="chip warning"
                  ><IconWarning width="11" height="11" />{view.summary
                    .notOffered} not offered</span
                >
              {/if}
              {#if view.summary.new + view.summary.changed + view.summary.fileMissing + view.summary.claimedTwice + view.summary.notOffered === 0}
                <span class="chip quiet-chip">No changes</span>
              {/if}
            </span>
          </div>
        {/if}
        {#if view.error !== null}
          <p class="error-line" role="alert">{view.error}</p>
        {/if}
        {#if folderState.detail !== ""}
          <p class="error-line" role="alert">{folderState.detail}</p>
        {/if}
        {#if view.ignoredFiles.length > 0}
          <!-- The old layout's files (orchestrator decision on open question 3): said once. -->
          <p
            class="ignored-line"
            title={view.ignoredFiles.join(", ")}
            data-testid="ignored-files"
          >
            <IconInfoCircle width="12" height="12" />
            <span
              >{view.ignoredFiles.length}
              <span class="mono">.md</span>
              {view.ignoredFiles.length === 1 ? "file" : "files"} directly in
              <span class="mono">{view.folder}</span>
              {view.ignoredFiles.length === 1 ? "is" : "are"} ignored: definitions
              belong in <span class="mono">agents/</span>.</span
            >
          </p>
        {/if}
      </section>
    </div>

    <div class="list-wrap">
      <div class="list">
        {#if empty}
          <section class="own" aria-labelledby="{fieldId}-own">
            <h2 id="{fieldId}-own">Agent definitions are files you own</h2>
            <p>
              bit reads every <span class="mono">.md</span> file in the folder
              as one definition: front matter with its name, role and
              description, then the agent's standing instructions — its system
              prompt. Each scan stores what it read in bit's database. Point bit
              at a folder with no <span class="mono">.md</span> files and the scan
              seeds it with bit's five defaults; after that the files are yours: change
              them in your editor, then Refresh.
            </p>
            <p class="git">
              <strong>Keep the folder in git.</strong> Several targets can point at
              the same folder and share its definitions; history, review and undo
              are git's, not bit's. Delete in bit never touches files, so a shared
              folder stays safe.
            </p>
          </section>
        {/if}
        {#each empty ? [] : byRole as group (group.role.id)}
          <section class="group" aria-label={group.role.label}>
            <div class="group-head">
              <h2>{group.role.label}</h2>
              <span class="count">{group.agents.length}</span>
              <span class="grow"></span>
              <span class="role-value">role: {group.role.id}</span>
            </div>
            <ul class="rows">
              {#if group.agents.length === 0}
                <li class="none">
                  None loaded. Sessions that need {withArticle(
                    group.role.label.toLowerCase(),
                  )} are refused by name until one is.
                </li>
              {/if}
              {#each group.agents as agent (agent.name)}
                <li class="row" class:missing={agent.state !== "loaded"}>
                  <a
                    class="row-link"
                    href={app.agentHref(agent.name)}
                    aria-label="{agent.name} · {agent.label}"
                    onclick={(event) => {
                      event.preventDefault();
                      app.openAgent(agent.name);
                    }}
                  >
                    <span class="who">
                      <span class="name-line">
                        <span class="name mono">{agent.name}</span>
                        <AgentMarks {agent} />
                      </span>
                      {#if agent.state === "file_missing"}
                        <span class="sub"
                          ><span class="mono struck">{agent.file}</span>
                          {#if agent.usedByShort !== null}
                            · <span class="warn"
                              >Used by {agent.usedByShort}</span
                            >
                            · {agent.usedBy.length > 0 ? "they run" : "it runs"} on
                            the stored text, loaded {dayText(agent.loadedAt)}
                          {:else}
                            · not used · its stored text was loaded {dayText(
                              agent.loadedAt,
                            )}
                          {/if}</span
                        >
                        <span class="sub faint-line"
                          >Removed from the folder. Other targets reading this
                          folder see the same.</span
                        >
                      {:else if agent.state === "file_not_offered"}
                        <span class="sub" title={notOfferedWhy(agent)}
                          ><span class="mono">{agent.file}</span>
                          · <span class="warn">not offered</span>: {notOfferedWhy(
                            agent,
                          )}</span
                        >
                        <span class="sub faint-line"
                          >{#if agent.usedByShort !== null}<span class="warn"
                              >Used by {agent.usedByShort}</span
                            >
                            ·{/if} it runs on the text loaded {dayText(
                            agent.loadedAt,
                          )} until the file is fixed</span
                        >
                      {:else if agent.state === "claimed_twice"}
                        <span class="sub"
                          >{#if agent.usedByShort !== null}<span class="warn"
                              >Used by {agent.usedByShort}</span
                            >
                            ·{/if} it runs on the text loaded {dayText(
                            agent.loadedAt,
                          )}</span
                        >
                      {:else}
                        <span class="sub">{agent.description}</span>
                      {/if}
                    </span>
                    <span class="label-cell"
                      ><span
                        class={["tag", agent.label]}
                        title={LABEL_TITLES[agent.label]}>{agent.label}</span
                      ></span
                    >
                    <span class="file mono"
                      >{agent.state === "file_missing" ||
                      agent.state === "file_not_offered"
                        ? ""
                        : agent.state === "claimed_twice"
                          ? `${String(agent.claimedBy.length)} files`
                          : agent.file}</span
                    >
                  </a>
                  {#if agent.state === "file_missing"}
                    <button
                      type="button"
                      class="inline-delete"
                      onclick={() => void folderState.askDelete(agent.name)}
                    >
                      <IconTrash width="12" height="12" />Delete…
                    </button>
                  {/if}
                  <MenuButton
                    items={rowMenu(agent)}
                    label="More actions for {agent.name}"
                    triggerClass="more"
                    align="end"
                    width={220}
                    fixed
                    onpick={(id) => pick(agent, id)}
                  >
                    {#snippet trigger()}<IconEllipsisH
                        width="14"
                        height="14"
                      />{/snippet}
                    {#snippet icon(item)}
                      {#if item.id === "open"}<IconEye
                          width="13"
                          height="13"
                        />{:else if item.id === "copy"}<IconCopy
                          width="13"
                          height="13"
                        />{:else}<IconTrash width="13" height="13" />{/if}
                    {/snippet}
                  </MenuButton>
                </li>
              {/each}
            </ul>
          </section>
        {/each}
      </div>
      <div class="fade" aria-hidden="true"></div>
    </div>

    <footer class="pinned">
      {#if view.problems.length > 0}
        <div class="not-offered" role="region" aria-label="Files not offered">
          <div class="no-head">
            <IconWarning width="13" height="13" class="warn-icon" />
            <span class="no-title"
              >{view.problems.length}
              {view.problems.length === 1 ? "file" : "files"} not offered</span
            >
            <span class="faint small"
              >· pickers don't list them. Fix the file, then Refresh.</span
            >
          </div>
          {#each view.problems as problem (problem.file + problem.problem)}
            <div class="no-row">
              <span class="mono no-file">{problem.file}</span>
              <span class="no-why">{problem.problem}</span>
            </div>
          {/each}
        </div>
      {/if}
      <p class="foot">
        <IconLock width="12" height="12" class="foot-icon" />
        <span
          >What an agent may do — its tools and its credential — comes from its
          role, never from its file. Its model is the pill's: <span
            class="mono nowrap">instance › model › thinking</span
          >, picked where a chain uses the definition.</span
        >
      </p>
    </footer>

    {#if helpOpen}
      <AgentHelpPanel
        folder={view.agentsFolder}
        {names}
        {checking}
        onrefresh={() => void refresh()}
        onclose={() => (helpOpen = false)}
      />
    {/if}
  {/if}
</div>

<style>
  .page {
    --edge: 32px;
    position: relative;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .head {
    display: flex;
    flex: none;
    align-items: flex-end;
    justify-content: space-between;
    gap: 24px;
    padding: 20px var(--edge) 16px;
    border-bottom: 1px solid var(--border-base);
  }
  .titles {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    max-width: 780px;
  }
  h1 {
    margin: 0;
    color: var(--text-base);
    font: 530 22px/28px var(--font-sans);
    letter-spacing: -0.01em;
  }
  .lead {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
    text-wrap: pretty;
  }
  .faint {
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .small {
    font-size: 12px;
  }
  .muted {
    color: var(--text-muted);
  }
  .base {
    color: var(--text-base);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .nowrap {
    white-space: nowrap;
  }
  .outline-btn {
    display: flex;
    flex: none;
    align-items: center;
    gap: 7px;
    height: 32px;
    padding: 0 12px;
    box-sizing: border-box;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    white-space: nowrap;
    cursor: pointer;
  }
  .outline-btn:hover {
    background: var(--overlay-hover);
  }
  .body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px var(--edge);
  }
  .quiet {
    margin: 0;
    color: var(--text-faint);
    font-size: 13px;
  }
  .folder-wrap {
    flex: none;
    padding: 20px var(--edge) 12px;
  }
  .folder {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px 16px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-layer-01);
  }
  .folder-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
  }
  .label {
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .field-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .field {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 8px;
    min-width: 0;
    height: 32px;
    padding: 0 10px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-deep);
    color: var(--icon-muted);
  }
  .field:focus-within {
    border-color: var(--border-focus);
  }
  .field.invalid {
    border-color: var(--state-border-warning);
  }
  .field input {
    flex: 1;
    min-width: 0;
    border: none;
    outline: none;
    background: transparent;
    color: var(--text-base);
    font: 400 13px/18px var(--font-mono);
  }
  .field input::placeholder {
    color: var(--text-faint);
  }
  .refresh {
    display: flex;
    flex: none;
    align-items: center;
    gap: 7px;
    height: 32px;
    padding: 0 12px;
    box-sizing: border-box;
    border: 1px solid var(--bg-inverse);
    border-radius: 6px;
    background: var(--bg-inverse);
    color: var(--bg-base);
    font: 500 12px/16px var(--font-sans);
    white-space: nowrap;
    cursor: pointer;
  }
  .refresh:hover {
    opacity: 0.88;
  }
  .refresh.busy {
    border-color: var(--border-strong);
    background: var(--bg-layer-02);
    color: var(--text-muted);
    cursor: default;
  }
  .refresh.busy:hover {
    opacity: 1;
  }
  .spin {
    display: inline-block;
    width: 11px;
    height: 11px;
    box-sizing: border-box;
    border: 2px solid var(--icon-muted);
    border-right-color: transparent;
    border-radius: 50%;
    animation: spin 0.9s linear infinite;
  }
  .small-spin {
    width: 10px;
    height: 10px;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  .status {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-height: 22px;
  }
  .status-left {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .status-left :global(.warn-icon),
  .no-head :global(.warn-icon) {
    flex: none;
    color: var(--state-fg-warning);
  }
  .status-left :global(.ok-icon) {
    flex: none;
    color: var(--state-fg-success, var(--text-base));
  }
  .warn {
    color: var(--state-fg-warning);
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 22px;
    padding: 0 8px;
    box-sizing: border-box;
    border-radius: 11px;
    font: 500 12px/16px var(--font-sans);
    white-space: nowrap;
  }
  .chip.solid {
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  .chip.ring {
    border: 1px solid var(--border-strong);
    color: var(--text-base);
  }
  .chip.warning {
    border: 1px solid var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
  }
  .chip.quiet-chip {
    border: 1px solid var(--border-base);
    color: var(--text-muted);
  }
  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text-base);
  }
  .ring-dot {
    width: 6px;
    height: 6px;
    box-sizing: border-box;
    border: 1.5px solid var(--text-base);
    border-radius: 50%;
  }
  .explain {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .error-line {
    margin: 0;
    color: var(--state-fg-warning);
    font: 400 12px/16px var(--font-sans);
  }
  .ignored-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    margin: 0;
    overflow: hidden;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
    white-space: nowrap;
  }
  .ignored-line > span {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ignored-line :global(svg) {
    flex: none;
  }
  .list-wrap {
    position: relative;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
  }
  .list {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 22px;
    min-height: 0;
    padding: 10px var(--edge) 24px;
    overflow-y: auto;
    scrollbar-color: var(--border-strong) transparent;
    scrollbar-width: thin;
  }
  .fade {
    position: absolute;
    right: 12px;
    bottom: 0;
    left: 0;
    height: 24px;
    background: linear-gradient(to bottom, transparent, var(--bg-base));
    pointer-events: none;
  }
  .own {
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-width: 680px;
    padding: 24px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 10px;
  }
  .own h2 {
    margin: 0;
    color: var(--text-base);
    font: 530 18px/24px var(--font-sans);
  }
  .own p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .own .git strong {
    color: var(--text-base);
    font-weight: 500;
  }
  .group {
    display: flex;
    flex-direction: column;
  }
  .group-head {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 0 12px 6px;
  }
  .group-head h2 {
    margin: 0;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .count {
    color: var(--text-muted);
    font: 500 11px/16px var(--font-mono);
  }
  .grow {
    flex: 1;
  }
  .role-value {
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
  }
  .rows {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--border-base);
    list-style: none;
  }
  .row {
    position: relative;
    display: flex;
    align-items: center;
    border-bottom: 1px solid var(--border-muted);
  }
  .row:hover {
    background: var(--overlay-hover);
  }
  .none {
    padding: 14px 12px;
    border-bottom: 1px solid var(--border-muted);
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .row-link {
    display: grid;
    flex: 1;
    grid-template-columns: minmax(0, 1fr) 72px 170px;
    gap: 16px;
    align-items: center;
    min-width: 0;
    min-height: 52px;
    padding: 7px 8px 7px 12px;
    box-sizing: border-box;
    color: inherit;
    text-decoration: none;
  }
  .row-link:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .who {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .name-line {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .name {
    color: var(--text-base);
    font: 500 13px/18px var(--font-mono);
  }
  .row.missing .name {
    color: var(--text-muted);
  }
  .sub {
    overflow: hidden;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .struck {
    color: var(--text-faint);
    text-decoration: line-through;
  }
  .faint-line {
    color: var(--text-faint);
  }
  .label-cell {
    display: flex;
  }
  .tag {
    display: inline-flex;
    flex: none;
    align-items: center;
    height: 20px;
    padding: 0 7px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 4px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .tag.edited {
    border-color: var(--border-strong);
    color: var(--text-base);
  }
  .tag.custom {
    border-color: var(--border-strong);
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  .file {
    overflow: hidden;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-mono);
    text-align: right;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .inline-delete {
    position: absolute;
    top: 50%;
    right: 44px;
    display: flex;
    align-items: center;
    gap: 7px;
    height: 28px;
    padding: 0 10px;
    box-sizing: border-box;
    transform: translateY(-50%);
    border: 1px solid var(--state-border-danger);
    border-radius: 6px;
    background: var(--bg-base);
    color: var(--state-fg-danger);
    font: 500 12px/16px var(--font-sans);
    white-space: nowrap;
    cursor: pointer;
  }
  .inline-delete:hover {
    background: var(--state-bg-danger);
  }
  .row :global(.more) {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    margin-right: 8px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .row :global(.more:hover) {
    background: var(--overlay-hover);
    color: var(--icon-base);
  }
  .pinned {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 14px;
    padding: 16px var(--edge) 20px;
    border-top: 1px solid var(--border-muted);
  }
  .not-offered {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 16px 6px;
    box-sizing: border-box;
    border: 1px solid var(--state-border-warning);
    border-radius: 8px;
    max-height: 200px;
    overflow-y: auto;
  }
  .no-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-bottom: 4px;
  }
  .no-title {
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .no-row {
    display: grid;
    grid-template-columns: 180px minmax(0, 1fr);
    gap: 16px;
    padding: 7px 0;
    border-top: 1px solid var(--border-muted);
  }
  .no-file {
    overflow: hidden;
    color: var(--text-base);
    font: 500 12px/18px var(--font-mono);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .no-why {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
  }
  .foot {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/17px var(--font-sans);
  }
  .foot :global(.foot-icon) {
    flex: none;
    margin-top: 2px;
    color: var(--icon-faint);
  }
  .field :global(.field-icon) {
    flex: none;
  }
</style>
