<script lang="ts">
  /**
   * One agent definition, read-only (A10 T5, T6; bug-forge D): `…/settings/agents/<name>`.
   *
   * - **File** (T5): the front matter as fields and the body in mono, as bit stored it at
   *   the last scan — the text sessions run from. Nothing is saved here: the hint says where
   *   change happens (the operator's editor, then Refresh). When bit ships newer default text
   *   than it seeded into the file, a disclosure shows bit's text — a plain "differs".
   * - **Side**: the role's real tools (`ROLE_TOOLS`, never the file's), where it is used,
   *   and the pill that picks its model where a chain names it.
   * - **What bit sends** (T6): the three parts in the order bit sends them — the system prompt
   *   (the body, the role's rules, the read_task line), the opening trigger, and the task read
   *   with read_task — rendered by `@bit/prompts`' `agentPreview` against built-in mock data,
   *   with the server's briefing ceiling on the task alone.
   *
   * Delete… is offered only once the file is missing (the operator's decision; T7b). While the
   * file is in the folder the header's Delete… is disabled, its title saying to remove the
   * file first (A10's updated T5/T6).
   */
  import { AGENT_DELETE_DISABLED_HINT } from "@bit/contracts";
  import {
    ENDPOINT_TOOLS,
    YOLO_TOOLS,
    agentPreview,
    roleSpec,
  } from "@bit/prompts";

  import { dayText, fullDateText } from "../dates";
  import { pillText, resolvePill } from "../modelPill";
  import AgentMarks from "../components/AgentMarks.svelte";
  import Banner from "../components/Banner.svelte";
  import CopyButton from "../components/CopyButton.svelte";
  import {
    IconAngleLeft,
    IconFile,
    IconInfoCircle,
    IconLock,
    IconPencil,
    IconTrash,
    IconWarning,
  } from "../icons";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let folderState = $derived(app.agentFolder);
  let detail = $derived(
    folderState.agent?.agent.name === app.openAgentName
      ? folderState.agent
      : undefined,
  );
  let tab = $state<"file" | "sends">("file");
  let showDefault = $state(true);
  let checking = $derived(
    folderState.busy || folderState.view?.scanning === true,
  );
  let ceiling = $derived(app.goalSettings.briefingCeiling ?? 320_000);

  let preview = $derived(
    detail === undefined
      ? undefined
      : agentPreview(detail.agent.role, detail.body),
  );
  let tools = $derived(
    detail === undefined ? [] : roleSpec(detail.agent.role).tools,
  );
  /** Those it is offered in YOLO mode alone (round yolo1), or in every other round alone. */
  let yoloTools = $derived(
    detail === undefined || !(detail.agent.role in ENDPOINT_TOOLS)
      ? undefined
      : YOLO_TOOLS[detail.agent.role as keyof typeof ENDPOINT_TOOLS],
  );
  const toolNote = (tool: string): string =>
    yoloTools?.on.includes(tool) === true
      ? " · only in YOLO mode"
      : yoloTools?.off.includes(tool) === true
        ? " · not in YOLO mode"
        : "";
  /** Why a file still in the folder is not offered: its line in the folder's problems. */
  let notOfferedWhy = $derived(
    folderState.view?.problems.find(
      (problem) => problem.file === detail?.agent.file,
    )?.problem ?? "see the files not offered in Agents",
  );
  const n = (value: number) => value.toLocaleString("en-US");

  const LABEL_TITLES: Record<string, string> = {
    default: "One of bit's defaults; the file matches bit's default text",
    edited:
      "One of bit's default names; the file differs from bit's default text",
    custom: "A definition you added",
  };

  const refresh = async () => {
    await folderState.refresh();
    if (app.openAgentName !== "")
      await folderState.loadDetail(app.viewTargetId, app.openAgentName);
  };

  $effect(() => {
    // The briefing ceiling the task part counts against (T6).
    void app.goalSettings.loadBriefingCeiling();
  });

  /** The whole file as stored, for Copy text. */
  let fileText = $derived(
    detail === undefined
      ? ""
      : [
          "---",
          ...detail.comments.map((line) => `# ${line}`),
          `name: ${detail.agent.name}`,
          `role: ${detail.agent.role}`,
          `description: ${JSON.stringify(detail.agent.description)}`,
          "---",
          "",
          detail.body,
          "",
        ].join("\n"),
  );
  let sentText = $derived(
    preview === undefined
      ? ""
      : [preview.systemPrompt.text, preview.opening, preview.task?.text ?? ""]
          .filter((part) => part !== "")
          .join("\n\n"),
  );
</script>

{#snippet toolChip(tool: string)}
  <span class="tool"
    ><span class="mono">{tool}</span>{#if toolNote(tool) !== ""}<span
        class="faint">{toolNote(tool)}</span
      >{/if}</span
  >
{/snippet}

<div class="page">
  {#if detail === undefined}
    <div class="body">
      <a
        class="back"
        href={app.targetSettingsHref("agents")}
        onclick={(event) => {
          event.preventDefault();
          app.openAgent("");
        }}><IconAngleLeft width="12" height="12" />Agents</a
      >
      {#if folderState.agentDetail !== ""}
        <Banner tone="danger">{folderState.agentDetail}</Banner>
      {:else}
        <p class="quiet" role="status">Reading {app.openAgentName}…</p>
      {/if}
    </div>
  {:else}
    {@const agent = detail.agent}
    <header class="head">
      <a
        class="back"
        href={app.targetSettingsHref("agents")}
        onclick={(event) => {
          event.preventDefault();
          app.openAgent("");
        }}><IconAngleLeft width="12" height="12" />Agents</a
      >
      <div class="title-row">
        <div class="title-left">
          <h1 class="mono">{agent.name}</h1>
          <span
            class="role-chip"
            title="The role decides the tools and the credential"
            ><IconLock width="10" height="10" />{roleSpec(agent.role)
              .label}</span
          >
          <span class={["label", agent.label]} title={LABEL_TITLES[agent.label]}
            >{agent.label}</span
          >
          <AgentMarks {agent} />
          <span class="loaded" title={fullDateText(agent.loadedAt)}
            >Loaded {dayText(agent.loadedAt)}</span
          >
        </div>
        <div class="title-right">
          <div class="tabs" role="tablist" aria-label="Definition">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "file"}
              class={["tab", tab === "file" && "on"]}
              onclick={() => (tab = "file")}>File</button
            >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "sends"}
              class={["tab", tab === "sends" && "on"]}
              onclick={() => (tab = "sends")}>What bit sends</button
            >
          </div>
          {#if agent.state === "file_missing"}
            <button
              type="button"
              class="delete"
              onclick={() => void folderState.askDelete(agent.name)}
              ><IconTrash width="12" height="12" />Delete…</button
            >
          {:else}
            <button
              type="button"
              class="delete-off"
              disabled
              aria-disabled="true"
              title={AGENT_DELETE_DISABLED_HINT}
              ><IconTrash width="12" height="12" />Delete…</button
            >
          {/if}
        </div>
      </div>
      <p class="description">{agent.description}</p>
      <div class="path-row">
        <IconFile width="12" height="12" />
        <span
          class={["mono", "path", agent.state === "file_missing" && "struck"]}
          >{detail.path}</span
        >
        <CopyButton text={detail.path} label="Copy path" words="Copy path" />
      </div>
    </header>

    <div class="columns">
      <div class="main">
        {#if agent.state !== "loaded"}
          <div class="warning-box" role="status">
            <IconWarning width="13" height="13" />
            <span>
              {#if agent.state === "file_missing"}
                Its file is gone from the folder. It keeps running on the text
                below, loaded {dayText(agent.loadedAt)}, until the file comes
                back — under any file name — or you delete it.
              {:else if agent.state === "file_not_offered"}
                {agent.file} is in the folder but is not offered: {notOfferedWhy}.
                It keeps running on the text below, loaded {dayText(
                  agent.loadedAt,
                )}, until the file is fixed. Delete is offered only once a file
                is missing.
              {:else}
                {agent.claimedBy.join(" and ")} both name {agent.name}, so
                neither is offered. It keeps running on the text below, loaded {dayText(
                  agent.loadedAt,
                )}, until one changes.
              {/if}
            </span>
          </div>
        {/if}

        {#if tab === "file"}
          <section class="card" aria-label="Front matter">
            <div class="card-head">
              <span class="caps">Front matter</span>
              <span class="faint"
                >between the two <span class="mono">---</span> lines</span
              >
            </div>
            {#each detail.comments as line, index (index)}
              <div class="comment mono"># {line}</div>
            {/each}
            <div class="field">
              <span class="key mono">name</span><span class="value mono"
                >{agent.name}</span
              >
            </div>
            <div class="field">
              <span class="key mono">role</span><span class="value mono"
                >{agent.role}</span
              >
            </div>
            <div class="field">
              <span class="key mono">description</span><span class="value mono"
                >{JSON.stringify(agent.description)}</span
              >
            </div>
          </section>

          <section class="card body-card" aria-label="Body · system prompt">
            <div class="card-head">
              <span class="caps">Body · system prompt</span>
              <span class="faint mono">{n(detail.body.length)} characters</span>
            </div>
            <pre class="mono">{detail.body}</pre>
          </section>

          <div class="hint-row">
            <span class="hint"
              ><IconPencil width="12" height="12" />Read-only. Edit the file in
              your editor, then Refresh.</span
            >
            <button
              type="button"
              class="small-outline"
              disabled={checking}
              onclick={() => void refresh()}
              >{checking ? "Checking…" : "Refresh"}</button
            >
          </div>

          {#if detail.newerDefault !== null}
            <section
              class="card newer"
              aria-label="bit's default changed since this file was seeded"
            >
              <p class="newer-head">
                <IconInfoCircle width="13" height="13" />bit's default changed
                since this file was seeded
              </p>
              <p class="newer-text">
                This bit ships newer default text for <span class="mono"
                  >{agent.name}</span
                >. Your file is untouched and stays in use. Read bit's text and
                copy what you want into your file.
              </p>
              <div class="newer-bar">
                <button
                  type="button"
                  class="disclose"
                  aria-expanded={showDefault}
                  onclick={() => (showDefault = !showDefault)}
                  ><span class="strong">bit's text</span><span class="faint">
                    · differs from your file</span
                  ></button
                >
                <CopyButton
                  text={detail.newerDefault}
                  label="Copy bit's text"
                  words="Copy bit's text"
                />
              </div>
              {#if showDefault}
                <pre class="mono dashed">{detail.newerDefault}</pre>
              {/if}
            </section>
          {/if}
        {:else if preview !== undefined}
          <div class="rendered">
            <span class="faint">Rendered against</span>
            <span class="sample"
              ><span class="sample-tag">Sample</span>Sample goal · A single-use
              coupon can be redeemed only once.</span
            >
          </div>
          <div class="rendered">
            <span class="sample mono">{preview.scenario}</span>
            <span class="faint"
              >Mock data — previews never read your goals.</span
            >
          </div>
          <p class="caps sends-head">What bit sends · three parts</p>
          <p class="faint sends-lead">
            In the order bit sends them. Part 1 is appended to the harness's own
            system prompt; the harness's tool definitions and CLAUDE.md /
            AGENTS.md are not shown.
          </p>

          <section class="part">
            <div class="part-head">
              <span class="num">1</span><span class="part-title"
                >System prompt</span
              >
              <span class="faint"
                >appended to the harness's own system prompt</span
              >
              <span class="grow"></span>
              <span class="faint mono from"
                ><IconFile width="11" height="11" />from {agent.file}</span
              >
            </div>
            <p class="caps sub-caps">The file's body · verbatim</p>
            <pre class="prose">{preview.systemPrompt.body}</pre>
            {#if preview.systemPrompt.roleRules !== "" || preview.systemPrompt.pointer !== ""}
              <div class="locked">
                <div class="locked-head">
                  <span class="strong">Role rules · from bit</span>
                  <span class="faint"
                    >what the {roleSpec(agent.role).label} role adds, then the read_task
                    line</span
                  >
                  <span class="grow"></span>
                  <span class="faint lock"
                    ><IconLock width="10" height="10" />Locked</span
                  >
                </div>
                <p class="caps sub-caps">Tools</p>
                <div class="tools">
                  {#each tools as tool (tool)}{@render toolChip(tool)}{/each}
                </div>
                <details class="rules">
                  <summary class="faint"
                    >The role's rules, as sent · {n(
                      preview.systemPrompt.roleRules.length,
                    )} characters</summary
                  >
                  <pre class="mono">{preview.systemPrompt.roleRules}</pre>
                </details>
                {#if preview.systemPrompt.pointer !== ""}
                  <p class="mono pointer">{preview.systemPrompt.pointer}</p>
                {/if}
              </div>
            {/if}
          </section>

          <section class="part">
            <div class="part-head">
              <span class="num">2</span><span class="part-title"
                >Opening message</span
              >
              <span class="faint">a short trigger from bit</span>
              <span class="grow"></span>
              <span class="faint lock"
                ><IconLock width="10" height="10" />Locked</span
              >
            </div>
            <pre class="mono">{preview.opening}</pre>
          </section>

          <section class="part">
            <div class="part-head">
              <span class="num">3</span><span class="part-title"
                >The task, read with read_task</span
              >
              <span class="faint">filled by bit</span>
              <span class="grow"></span>
              {#if preview.task !== null}
                <span class="meter" aria-hidden="true"
                  ><span
                    style:width="{Math.min(
                      100,
                      (preview.task.text.length / ceiling) * 100,
                    )}%"
                  ></span></span
                >
                <span class="mono count"
                  >{n(preview.task.text.length)} / {n(ceiling)}</span
                >
              {/if}
            </div>
            {#if preview.task === null}
              <p class="faint">
                The importer reads no task: its program pages come in its
                opening message, part 2.
              </p>
            {:else}
              <p class="faint">
                Ceiling {n(ceiling)} characters · set by the server · applies to the
                task only. Over it the task is refused, never cut.
              </p>
              <details class="fold" open>
                <summary
                  ><span class="caps">Briefing</span><span class="grow"
                  ></span><span class="mono faint"
                    >{n(preview.task.briefing.length)}</span
                  ></summary
                >
                <pre class="mono">{preview.task.briefing}</pre>
              </details>
              <details class="fold">
                <summary
                  ><span class="caps">As read_task returns it</span><span
                    class="grow"
                  ></span><span class="mono faint"
                    >{n(preview.task.text.length)} · folded</span
                  ></summary
                >
                <pre class="mono">{preview.task.text}</pre>
              </details>
            {/if}
          </section>
        {/if}
      </div>

      <aside class="side">
        {#if tab === "file"}
          <section>
            <p class="caps">Tools · from the role</p>
            <div class="tools">
              {#each tools as tool (tool)}{@render toolChip(tool)}{/each}
            </div>
            <p class="side-text">
              They come from the role — {roleSpec(agent.role).label} — never from
              the file: a file can't grant itself a tool. Its credential comes from
              the role too.
            </p>
          </section>
          <section>
            <p class="caps">Used by</p>
            {#if agent.usedBy.length === 0}
              <p class="side-text strong">Not used yet</p>
              <p class="side-text">
                Pick it in a chain: Goal defaults or a goal's Settings.
              </p>
            {:else}
              {#each agent.usedBy as place (place)}
                <p class="side-text strong">{place}</p>
              {/each}
            {/if}
          </section>
          <section>
            <p class="caps">Model · from the pill</p>
            {#if detail.models.length === 0}
              <p class="side-text">
                Each chain picks it where it names this definition.
              </p>
            {:else}
              {#each detail.models as use, index (index)}
                <p class="side-text">
                  <span class="mono strong"
                    >{pillText(
                      resolvePill(use, app.harnesses, agent.role),
                    )}</span
                  >
                  in {use.where}.
                </p>
              {/each}
            {/if}
          </section>
        {:else if preview !== undefined}
          <section>
            <p class="caps">Mock data</p>
            {#each preview.samples as sample (sample.label)}
              <p class="sample-label">{sample.label}</p>
              <p class="side-text strong pre">{sample.value}</p>
            {/each}
          </section>
          <section>
            <p class="caps">Size</p>
            <p class="size">
              <span>1 · System prompt</span><span class="mono"
                >{n(preview.systemPrompt.text.length)}</span
              >
            </p>
            <p class="size">
              <span>2 · Opening</span><span class="mono"
                >{n(preview.opening.length)}</span
              >
            </p>
            <p class="size">
              <span>3 · Task</span><span class="mono"
                >{preview.task === null
                  ? "—"
                  : `${n(preview.task.text.length)} / ${n(ceiling)}`}</span
              >
            </p>
            <p class="side-text">
              The {n(ceiling)}-character ceiling, set by the server, applies to
              the task alone, never to your file or the opening message.
            </p>
          </section>
        {/if}
      </aside>
    </div>

    <footer class="foot">
      <span class="hint"
        ><IconPencil width="12" height="12" />{tab === "file"
          ? "Read-only · bit never deletes this file, and edits it only to bring it up to bit's newer default while it is exactly as bit seeded it."
          : `Preview is read-only. Edit ${agent.file} in your editor, then Refresh.`}</span
      >
      <CopyButton
        text={tab === "file" ? fileText : sentText}
        label="Copy text"
        words="Copy text"
      />
    </footer>
  {/if}
</div>

<style>
  .page {
    --edge: 32px;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    container-type: inline-size;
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
  .mono {
    font-family: var(--font-mono);
  }
  .strong {
    color: var(--text-base);
  }
  .faint {
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .faint.mono {
    font-family: var(--font-mono);
  }
  .grow {
    flex: 1;
  }
  .caps {
    margin: 0;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .head {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 6px;
    padding: 16px var(--edge) 16px;
    border-bottom: 1px solid var(--border-base);
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    width: fit-content;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    text-decoration: none;
  }
  .back:hover {
    color: var(--text-base);
  }
  .title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .title-left {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  h1 {
    margin: 0;
    color: var(--text-base);
    font: 500 21px/28px var(--font-mono);
  }
  .role-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 20px;
    padding: 0 8px;
    box-sizing: border-box;
    border-radius: 4px;
    background: var(--bg-layer-02);
    color: var(--text-base);
    font: 500 11px/16px var(--font-sans);
  }
  .label {
    display: inline-flex;
    align-items: center;
    height: 20px;
    padding: 0 7px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 4px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
  }
  .label.edited {
    border-color: var(--border-strong);
    color: var(--text-base);
  }
  .label.custom {
    border-color: var(--border-strong);
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  .loaded {
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .title-right {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .tabs {
    display: flex;
    padding: 2px;
    border: 1px solid var(--border-base);
    border-radius: 7px;
  }
  .tab {
    height: 28px;
    padding: 0 10px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .tab.on {
    background: var(--bg-layer-03, var(--bg-layer-02));
    color: var(--text-base);
  }
  .delete {
    display: flex;
    align-items: center;
    gap: 7px;
    height: 32px;
    padding: 0 12px;
    box-sizing: border-box;
    border: 1px solid var(--state-border-danger);
    border-radius: 6px;
    background: transparent;
    color: var(--state-fg-danger);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .delete:hover {
    background: var(--state-bg-danger);
  }
  /* Disabled while the file is in the folder (A10 T5/T6): its title says why. */
  .delete-off {
    display: flex;
    align-items: center;
    gap: 7px;
    height: 32px;
    padding: 0 12px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: transparent;
    color: var(--text-faint);
    font: 500 12px/16px var(--font-sans);
    white-space: nowrap;
    cursor: not-allowed;
  }
  .description {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .path-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    color: var(--icon-faint);
  }
  .path {
    overflow: hidden;
    color: var(--text-faint);
    font-size: 12px;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .struck {
    text-decoration: line-through;
  }
  .columns {
    display: flex;
    flex: 1;
    min-height: 0;
  }
  .main {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 16px;
    min-width: 0;
    padding: 20px var(--edge) 28px;
    overflow-y: auto;
  }
  /* Cards keep their height: the column scrolls, not each card. */
  .main > :global(*) {
    flex: none;
  }
  /*
   * A narrow page (1024 with the rail and the settings nav): the side panel goes under the
   * main column rather than squeezing it to a quarter of the width (bug-forge D, a departure
   * from A10 T5/T6's fixed side column).
   */
  @container (max-width: 760px) {
    .columns {
      flex-direction: column;
      overflow-y: auto;
    }
    .main {
      flex: none;
      overflow: visible;
    }
    .side {
      align-self: stretch;
      width: 100%;
      padding: 20px var(--edge) 28px;
      overflow: visible;
      border-top: 1px solid var(--border-muted);
      border-left: none;
    }
  }
  .side {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 24px;
    width: 290px;
    padding: 24px 24px;
    box-sizing: border-box;
    overflow-y: auto;
    border-left: 1px solid var(--border-muted);
  }
  .side section {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .side-text {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .side-text.pre {
    white-space: pre-wrap;
  }
  .sample-label {
    margin: 4px 0 -4px;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  .size {
    display: flex;
    justify-content: space-between;
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .tools {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .tool {
    display: inline-flex;
    align-items: center;
    height: 22px;
    padding: 0 6px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 4px;
    background: var(--bg-layer-02);
    color: var(--text-base);
    font-size: 12px;
    white-space: pre;
  }
  .warning-box {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 10px 14px;
    border: 1px solid var(--state-border-warning);
    border-radius: 8px;
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
    font: 400 12px/18px var(--font-sans);
  }
  .card {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-layer-01);
    overflow: hidden;
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border-muted);
  }
  .comment {
    padding: 8px 14px;
    border-bottom: 1px solid var(--border-muted);
    color: var(--text-faint);
    font-size: 12px;
  }
  .field {
    display: grid;
    grid-template-columns: 122px minmax(0, 1fr);
    gap: 12px;
    padding: 8px 14px;
    border-bottom: 1px solid var(--border-muted);
    font-size: 12px;
    line-height: 18px;
  }
  .field:last-child {
    border-bottom: none;
  }
  .key {
    color: var(--text-faint);
  }
  .value {
    color: var(--text-base);
  }
  pre {
    margin: 0;
    padding: 14px 16px;
    overflow-x: auto;
    color: var(--text-base);
    font: 400 13px/20px var(--font-mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .body-card pre {
    background: var(--bg-deep);
  }
  .hint-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .hint {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .small-outline {
    height: 28px;
    padding: 0 10px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .newer {
    padding: 14px 16px;
    gap: 8px;
  }
  .newer-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .newer-text {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .newer-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .disclose {
    border: none;
    background: transparent;
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .dashed {
    border: 1px dashed var(--border-strong);
    border-radius: 6px;
    color: var(--text-muted);
  }
  .rendered {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }
  .sample {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 30px;
    padding: 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  .sample.mono {
    font-family: var(--font-mono);
  }
  .sample-tag {
    padding: 0 5px;
    border: 1px solid var(--border-strong);
    border-radius: 3px;
    color: var(--text-muted);
    font: 500 10px/16px var(--font-mono);
    text-transform: uppercase;
  }
  .sends-head {
    margin-top: 6px;
  }
  .sends-lead {
    margin: -8px 0 0;
  }
  .part {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px 16px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
  }
  .part pre {
    padding: 0;
    font-size: 12px;
    line-height: 19px;
  }
  .part pre.prose {
    font: 400 13px/22px var(--font-sans);
  }
  .part-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }
  .num {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    box-sizing: border-box;
    border: 1px solid var(--border-strong);
    border-radius: 50%;
    color: var(--text-base);
    font: 500 11px/1 var(--font-sans);
  }
  .part-title {
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .from {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .lock {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .sub-caps {
    margin-top: 2px;
  }
  .locked {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 14px;
    border: 1px dashed var(--border-strong);
    border-radius: 6px;
    background: var(--bg-deep);
  }
  .locked-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font: 500 12px/16px var(--font-sans);
  }
  .rules summary,
  .fold summary {
    display: flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
  }
  .rules pre {
    margin-top: 8px;
    color: var(--text-muted);
  }
  .pointer {
    margin: 0;
    color: var(--text-base);
    font-size: 12px;
  }
  .fold {
    padding: 10px 12px;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    background: var(--bg-layer-01);
  }
  .fold pre {
    margin-top: 10px;
    color: var(--text-muted);
  }
  .meter {
    width: 120px;
    height: 4px;
    border-radius: 2px;
    background: var(--bg-layer-02);
    overflow: hidden;
  }
  .meter span {
    display: block;
    height: 100%;
    background: var(--text-muted);
  }
  .count {
    color: var(--text-base);
    font-size: 12px;
  }
  .foot {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px var(--edge);
    border-top: 1px solid var(--border-base);
  }
</style>
