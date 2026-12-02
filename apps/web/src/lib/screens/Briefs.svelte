<script lang="ts">
  /**
   * Target settings › Briefs (A10 B1–B3, B6, B8; bug-forge E): what bit says into a session
   * that already exists, at one fixed moment each, and the files in `briefs/` that word it.
   *
   * A second tab of the agent definitions folder: there is no folder setting here (the path
   * is Agents'), and Refresh is the same scan — one scan reads `agents/` and `briefs/`. Only
   * bit's moments are listed, grouped by who receives them; a moment with no file sends bit's
   * text, so a moment is never empty. **When a brief is sent is bit's**, never the file's.
   *
   * - A row: the moment (mono, what a file's front matter names), Sent when …, From → To, the
   *   label (default · edited · bit's text) and the file. It opens the brief read-only (B4).
   * - A file that disappeared is **file missing**: bit keeps sending the text it last loaded,
   *   and Delete… — offered only then — drops bit's copy (B7). bit never deletes a file.
   * - Files bit cannot use are **not offered**, with the reason (B6); the row says which text
   *   is sent instead: the text last loaded, or bit's text.
   * - **Write a brief file** opens the help panel (B8): help, not a form.
   */
  import {
    AGENT_DELETE_DISABLED_HINT,
    type BriefFolderView,
    type BriefRowView,
  } from "@bit/contracts";
  import { BRIEF_GROUPS, briefsOfGroup, builtInBrief } from "@bit/prompts";

  import { dayText, fullDateText } from "../dates";
  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import BriefHelpPanel from "../components/BriefHelpPanel.svelte";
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

  let folderState = $derived(app.briefFolder);
  let view = $derived<BriefFolderView | undefined>(
    folderState.targetId === app.viewTargetId ? folderState.view : undefined,
  );
  let checking = $derived(folderState.busy || view?.scanning === true);
  let helpOpen = $state(false);
  const fieldId = $props.id();

  let groups = $derived(
    BRIEF_GROUPS.map((group) => ({
      group,
      briefs: briefsOfGroup(group.id).flatMap((spec) => {
        const row = view?.briefs.find((brief) => brief.moment === spec.id);
        return row === undefined ? [] : [{ spec, row }];
      }),
    })),
  );

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => undefined);
  };

  /** "Sent when a round starts": bit's sentence, its first letter lowered. */
  const sentWhen = (moment: string): string => {
    const words = builtInBrief(moment)?.sentWhen ?? "";
    return `Sent when ${words.charAt(0).toLowerCase()}${words.slice(1)}`;
  };

  /** "bit → next worker", with an arrow the design draws. */
  const fromTo = (moment: string): string => builtInBrief(moment)?.fromTo ?? "";

  const LABEL_WORDS: Record<BriefRowView["label"], string> = {
    default: "default",
    edited: "edited",
    builtin: "bit's text",
  };
  const LABEL_TITLES: Record<BriefRowView["label"], string> = {
    default: "The file's text is bit's text for this moment",
    edited: "The file's text differs from bit's text for this moment",
    builtin: "No file: bit sends its built-in text",
  };

  /**
   * What is sent instead, said on a row whose file is not used. A stored text that no
   * longer passes bit's rules is not sent either (PC review 1, PC-5): the row says bit's
   * text is, and why.
   */
  const sendingWords = (row: BriefRowView): string =>
    row.storedProblem !== null
      ? `sending bit's text: the text loaded ${row.loadedAt === null ? "earlier" : dayText(row.loadedAt)} no longer passes bit's rules (${row.storedProblem})`
      : row.sending === "stored" && row.loadedAt !== null
        ? `sending the text loaded ${dayText(row.loadedAt)}`
        : "sending bit's text: nothing was ever loaded";

  const pathOf = (row: BriefRowView): string =>
    view === undefined || row.file === null
      ? ""
      : `${view.briefsFolder}/${row.file}`;

  /** Open, Copy file path, then Delete… — disabled, with why, unless the file is missing. */
  const rowMenu = (row: BriefRowView) => {
    const missing = row.state === "file_missing";
    return [
      { id: "open", label: "Open brief" },
      ...(row.file === null
        ? []
        : [{ id: "copy", label: "Copy file path", separator: true }]),
      ...(row.state === null
        ? []
        : [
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
          ]),
    ];
  };

  const pick = (row: BriefRowView, id: string) => {
    if (id === "open") app.openBrief(row.moment);
    else if (id === "copy") copy(pathOf(row));
    else if (id === "delete") void folderState.askDelete(row.moment);
  };

  /** A row's files not offered, named: "a.md and b.md". */
  const filesWords = (files: readonly string[]): string =>
    files.length <= 1
      ? (files[0] ?? "")
      : `${files.slice(0, -1).join(", ")} and ${files[files.length - 1] ?? ""}`;

  /** The moments and what each sends now, for the help panel (B8). */
  let rows = $derived(view?.briefs ?? []);
</script>

<div class="page">
  <header class="head">
    <div class="titles">
      <h1>Briefs</h1>
      <p class="lead">
        What bit says into a session that already exists, at one fixed moment.
        Each brief is a Markdown file in the <span class="mono">briefs/</span> folder
        below: change its wording in your own editor, then Refresh. When a brief is
        sent is bit's, never the file's.
      </p>
      <p class="faint">
        The <span class="mono">briefs/</span> subfolder of the agent definitions folder
        on Agents. One Refresh reads both.
      </p>
    </div>
    <button
      type="button"
      class="outline-btn"
      aria-expanded={helpOpen}
      onclick={() => (helpOpen = true)}
    >
      <IconFile width="13" height="13" />Write a brief file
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
        <p class="quiet" role="status">Reading this target's briefs…</p>
      {/if}
    </div>
  {:else}
    <div class="folder-wrap">
      <section class="folder" aria-labelledby="{fieldId}-label">
        <div class="folder-head">
          <span id="{fieldId}-label" class="label">Briefs folder</span>
          <span class="faint small"
            >One <span class="mono">.md</span> file per moment · the file name is
            free</span
          >
        </div>
        <div class="field-row">
          <div class="field static" class:invalid={view.error !== null}>
            <IconFolder width="14" height="14" class="field-icon" />
            <span class="static-path" title={view.briefsFolder}
              >{view.briefsFolder}</span
            >
            <button
              type="button"
              class="set-on"
              title="The folder is set on Agents"
              onclick={() => app.openTargetSettings("agents")}
              >Folder set on Agents</button
            >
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
              title="Scan the folder again — agents and briefs: bit reads it 10 s after launch and when you press Refresh"
              onclick={() => void folderState.refresh()}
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
                >· agent definitions and briefs; the list below stays in use
                until it ends</span
              >
            </span>
          </div>
        {:else if view.loadedAt === null && view.error === null}
          <div class="status" role="status">
            <span class="status-left">
              <span class="muted"
                ><span class="mono">briefs/</span> has not been read yet · the
                next Refresh writes bit's text for every moment if it has no
                <span class="mono">.md</span> files, then reads it</span
              >
            </span>
          </div>
        {:else}
          <div class="status" role="status">
            <span class="status-left">
              {#if view.error !== null}
                <IconWarning width="12" height="12" class="warn-icon" />
                <span class="warn"
                  >Can't read <span class="mono">{view.briefsFolder}</span
                  ></span
                >
                <span class="faint"
                  >· {view.loadedAt === null
                    ? "bit sends its own text for every moment"
                    : `sending the texts loaded ${dayText(view.loadedAt)}`}</span
                >
              {:else if view.seeded !== null}
                <IconCheck width="12" height="12" class="ok-icon" />
                <span class="base"
                  >Seeded {view.seeded.count} briefs into
                  <span class="mono">{view.briefsFolder}</span>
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
                  {view.summary.claimedTwice === 1 ? "moment" : "moments"} claimed
                  twice</span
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
      </section>
    </div>

    <div class="list-wrap">
      <div class="list">
        {#each groups as { group, briefs } (group.id)}
          <section class="group" aria-label={group.label}>
            <div class="group-head">
              <h2>{group.label}</h2>
              <span class="count">{briefs.length}</span>
              <span class="grow"></span>
              <span class="role-value">to: {group.to}</span>
            </div>
            <ul class="rows">
              {#each briefs as { row } (row.moment)}
                {@const missing = row.state === "file_missing"}
                {@const unused =
                  row.state === "claimed_twice" ||
                  row.state === "file_not_offered" ||
                  (row.notOffered.length > 0 && row.state !== "loaded") ||
                  row.storedProblem !== null}
                <li
                  class="row"
                  class:missing={(row.state !== null &&
                    row.state !== "loaded") ||
                    row.storedProblem !== null}
                  data-moment={row.moment}
                >
                  <a
                    class="row-link brief-link"
                    href={app.briefHref(row.moment)}
                    aria-label="{row.moment} · {LABEL_WORDS[row.label]}"
                    onclick={(event) => {
                      event.preventDefault();
                      app.openBrief(row.moment);
                    }}
                  >
                    <span class="who">
                      <span class="name-line">
                        <span class="name mono">{row.moment}</span>
                        {#if row.state === "claimed_twice"}
                          <span class="mark-two"
                            ><IconWarning width="10" height="10" />two files</span
                          >
                        {:else if row.state === null && row.notOffered.length > 0}
                          <span class="mark-two"
                            ><IconWarning width="10" height="10" />not offered</span
                          >
                        {:else if row.storedProblem !== null && row.state === "loaded"}
                          <span class="mark-two"
                            ><IconWarning width="10" height="10" />not sent</span
                          >
                        {:else}
                          <AgentMarks
                            agent={{
                              mark: row.mark,
                              state: row.state ?? undefined,
                            }}
                          />
                        {/if}
                        {#if row.unknownVariables.length > 0}
                          <span
                            class="note"
                            title={row.unknownVariables
                              .map((name) => `{{ V.${name} }}`)
                              .join(", ")}
                            ><IconInfoCircle width="11" height="11" />{row
                              .unknownVariables.length}
                            unknown {row.unknownVariables.length === 1
                              ? "variable"
                              : "variables"}, sent as written</span
                          >
                        {/if}
                      </span>
                      {#if missing}
                        <span class="sub warn-line"
                          ><span class="mono struck">{row.file}</span>
                          · {sendingWords(row)}</span
                        >
                        <span class="sub faint-line"
                          >Removed from the folder. Other targets reading this
                          folder see the same.</span
                        >
                      {:else if unused}
                        <!-- A stored text that is not sent wraps (PC-5): what is sent and why is the
                             row's whole point, and a tablet's width would cut it to its first words. -->
                        <span
                          class="sub warn-line"
                          class:wraps={row.storedProblem !== null}
                          title={[
                            ...row.notOffered.map(
                              (each) => `${each.file}: ${each.problem}`,
                            ),
                            ...(row.storedProblem === null
                              ? []
                              : [
                                  `The stored text is not sent: ${row.storedProblem}`,
                                ]),
                          ].join("\n")}
                          ><span class="mono"
                            >{filesWords(
                              row.state === "claimed_twice"
                                ? row.claimedBy
                                : row.notOffered.length > 0
                                  ? row.notOffered.map((each) => each.file)
                                  : row.file === null
                                    ? []
                                    : [row.file],
                            )}</span
                          >
                          not used · {sendingWords(row)}</span
                        >
                      {:else}
                        <span class="sub">{sentWhen(row.moment)}</span>
                      {/if}
                    </span>
                    <span class="from-to" title={fromTo(row.moment)}
                      >{fromTo(row.moment)}</span
                    >
                    <span class="label-cell"
                      ><span
                        class={["tag", row.label]}
                        title={LABEL_TITLES[row.label]}
                        >{LABEL_WORDS[row.label]}</span
                      ></span
                    >
                    <span class="file mono"
                      >{missing
                        ? ""
                        : row.state === "claimed_twice"
                          ? `${String(row.claimedBy.length)} files`
                          : row.file === null
                            ? row.notOffered.length > 0
                              ? (row.notOffered[0]?.file ?? "")
                              : "no file"
                            : row.file}</span
                    >
                  </a>
                  {#if missing}
                    <button
                      type="button"
                      class="inline-delete"
                      onclick={() => void folderState.askDelete(row.moment)}
                    >
                      <IconTrash width="12" height="12" />Delete…
                    </button>
                  {/if}
                  <MenuButton
                    items={rowMenu(row)}
                    label="More actions for {row.moment}"
                    triggerClass="more"
                    align="end"
                    width={240}
                    fixed
                    onpick={(id) => pick(row, id)}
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
              >· bit sends other text for those moments. Fix the file, then
              Refresh.</span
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
          >A file sets a brief's wording, never its moment: bit decides when
          each is sent and to whom, and no file can add a moment. Locked blocks
          such as the scope and the data rule are bit's text, wherever the file
          places them.</span
        >
      </p>
    </footer>

    {#if helpOpen}
      <BriefHelpPanel
        folder={view.briefsFolder}
        {rows}
        {checking}
        onrefresh={() => void folderState.refresh()}
        onclose={() => (helpOpen = false)}
      />
    {/if}
  {/if}
</div>

<style>
  .page {
    --edge: 32px;
    position: relative;
    container-type: inline-size;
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

  .from-to {
    overflow: hidden;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .tag.builtin {
    border-style: dashed;
    color: var(--text-muted);
  }
  .note {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    overflow: hidden;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .note :global(svg) {
    flex: none;
  }
  .sub.warn-line {
    color: var(--state-fg-warning);
  }
  .sub.wraps {
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .field.static {
    color: var(--icon-muted);
  }
  .static-path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: var(--text-base);
    font: 400 13px/18px var(--font-mono);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .set-on {
    flex: none;
    border: none;
    background: transparent;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .set-on:hover {
    color: var(--text-base);
    text-decoration: underline;
  }
  .seed-list {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    border-top: 1px solid var(--border-muted);
    list-style: none;
  }
  .row-link.brief-link {
    grid-template-columns: minmax(0, 1fr) 150px 82px 170px;
  }
  /* A tablet's width (1024): from → to gives way to the moment; the group says who receives it. */
  @container (max-width: 820px) {
    .row-link.brief-link {
      grid-template-columns: minmax(0, 1fr) 82px 150px;
    }
    .from-to {
      display: none;
    }
  }
  .brief-link .name-line {
    flex-wrap: wrap;
    row-gap: 2px;
  }
  .brief-link .name {
    white-space: nowrap;
  }
  .mark-two {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 5px;
    height: 18px;
    padding: 0 7px 0 5px;
    box-sizing: border-box;
    border: 1px solid var(--state-border-warning);
    border-radius: 9px;
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
</style>
