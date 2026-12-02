<script lang="ts">
  /**
   * One brief, read-only (A10 B4, B5; bug-forge E): `…/settings/briefs/<moment>`.
   *
   * - **File** (B4): the front matter as fields and the body in mono, as bit stored it at the
   *   last scan — the text it sends — with `{{ V.… }}` variables tinted and `{{ B.… }}` locked
   *   blocks marked. A moment with no file shows bit's text. When bit ships newer text than
   *   it seeded into the file, a disclosure shows bit's text: a plain "differs".
   * - **What bit sends** (B5): the brief rendered against bit's mock scenarios for the moment,
   *   by `@bit/prompts`' `briefPreview` — the same template, values and render the server
   *   sends with, so the preview cannot drift from what is sent. Variables are tinted; locked
   *   blocks are opened up to show bit's text, where the file places them.
   * - **Side**: when it is sent, from → to, the moment's variables and its locked blocks.
   *
   * Delete… is offered only once the file is missing (B7); while the file is in the folder it is
   * disabled with the hint to remove the file first. A moment on bit's text has nothing to
   * delete.
   */
  import {
    AGENT_DELETE_DISABLED_HINT,
    type PromptBriefId,
  } from "@bit/contracts";
  import {
    BRIEF_GROUPS,
    briefBodyText,
    briefFileText,
    briefPreview,
    briefTemplate,
    builtInBrief,
    isBriefMoment,
    type RenderedSegment,
  } from "@bit/prompts";

  import { dayText, fullDateText } from "../dates";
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

  let folderState = $derived(app.briefFolder);
  let detail = $derived(
    folderState.brief?.brief.moment === app.openBriefMoment
      ? folderState.brief
      : undefined,
  );
  let moment = $derived<PromptBriefId | undefined>(
    isBriefMoment(app.openBriefMoment) ? app.openBriefMoment : undefined,
  );
  let spec = $derived(moment === undefined ? undefined : builtInBrief(moment));
  let tab = $state<"file" | "sends">("file");
  let showDefault = $state(true);
  let scenarioIndex = $state(0);
  let checking = $derived(
    folderState.busy || folderState.view?.scanning === true,
  );
  /** The body bit sends from: the stored copy, or bit's text when there is none. */
  let body = $derived(
    detail?.body ?? (spec === undefined ? "" : briefBodyText(spec.builtIn)),
  );
  let previews = $derived(
    moment === undefined
      ? []
      : briefPreview(moment, briefTemplate(moment, detail?.body ?? undefined)),
  );
  let preview = $derived(
    previews[Math.min(scenarioIndex, previews.length - 1)],
  );
  let group = $derived(
    BRIEF_GROUPS.find((each) => each.id === spec?.group)?.label ?? "",
  );
  const n = (value: number) => value.toLocaleString("en-US");

  const LABEL_WORDS: Record<string, string> = {
    default: "default",
    edited: "edited",
    builtin: "bit's text",
  };
  const LABEL_TITLES: Record<string, string> = {
    default: "The file's text is bit's text for this moment",
    edited: "The file's text differs from bit's text for this moment",
    builtin: "No file: bit sends its built-in text",
  };

  /** "sent when a round starts": bit's sentence, its first letter lowered. */
  let sentWhen = $derived(
    spec === undefined
      ? ""
      : `${spec.sentWhen.charAt(0).toLowerCase()}${spec.sentWhen.slice(1)}`,
  );
  let known = $derived(new Set(spec?.variables.map((each) => each.name) ?? []));

  /**
   * A body line as pieces: text, a `{{ V.… }}` the moment has (tinted), one it does not (as
   * written), and a `{{ B.… }}` alone on its line (a locked block).
   */
  const pieces = (
    line: string,
  ): readonly {
    kind: "text" | "var" | "unknown" | "block";
    text: string;
  }[] => {
    if (/^\s*\{\{\s*B\.[A-Za-z_][A-Za-z0-9_]*\s*\}\}\s*$/.test(line))
      return [{ kind: "block", text: line.trim() }];
    const out: { kind: "text" | "var" | "unknown" | "block"; text: string }[] =
      [];
    let at = 0;
    for (const match of line.matchAll(
      /\{\{\s*V\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g,
    )) {
      if (match.index > at)
        out.push({ kind: "text", text: line.slice(at, match.index) });
      out.push({
        kind: known.has(match[1] ?? "") ? "var" : "unknown",
        text: match[0],
      });
      at = match.index + match[0].length;
    }
    if (at < line.length) out.push({ kind: "text", text: line.slice(at) });
    return out;
  };

  /** A rendered message as one string, for Copy text. */
  const sentText = (segments: readonly RenderedSegment[], header?: string) =>
    `${header === undefined ? "" : `${header}\n\n`}${segments.map((segment) => segment.text).join("")}`;

  let fileText = $derived(
    spec === undefined
      ? ""
      : briefFileText(spec, detail?.comments ?? [], detail?.body ?? undefined),
  );
  /** The values the scenario fills, for the side panel. */
  let filled = $derived(
    preview === undefined
      ? []
      : (spec?.variables ?? [])
          .map((variable) => ({
            name: variable.name,
            value: preview.scenario.values.variables[variable.name] ?? "",
          }))
          .filter((each) => each.value !== ""),
  );
  let row = $derived(detail?.brief);
  let unusedBecause = $derived(
    row === undefined
      ? []
      : row.notOffered.map((each) => `${each.file}: ${each.problem}`),
  );
</script>

<div class="page">
  {#if detail === undefined || spec === undefined || row === undefined}
    <div class="body">
      <a
        class="back"
        href={app.targetSettingsHref("briefs")}
        onclick={(event) => {
          event.preventDefault();
          app.openBrief("");
        }}><IconAngleLeft width="12" height="12" />Briefs</a
      >
      {#if folderState.briefDetail !== ""}
        <Banner tone="danger">{folderState.briefDetail}</Banner>
      {:else}
        <p class="quiet" role="status">Reading {app.openBriefMoment}…</p>
      {/if}
    </div>
  {:else}
    <header class="head">
      <a
        class="back"
        href={app.targetSettingsHref("briefs")}
        onclick={(event) => {
          event.preventDefault();
          app.openBrief("");
        }}><IconAngleLeft width="12" height="12" />Briefs</a
      >
      <div class="title-row">
        <div class="title-left">
          <h1 class="mono">{row.moment}</h1>
          <span
            class="role-chip"
            title="The moment is bit's: when it is sent, and to whom"
            ><IconLock width="10" height="10" />{group}</span
          >
          <span class={["label", row.label]} title={LABEL_TITLES[row.label]}
            >{LABEL_WORDS[row.label]}</span
          >
          <AgentMarks
            agent={{ mark: row.mark, state: row.state ?? undefined }}
          />
          {#if row.loadedAt !== null}
            <span class="loaded" title={fullDateText(row.loadedAt)}
              >Loaded {dayText(row.loadedAt)}</span
            >
          {/if}
        </div>
        <div class="title-right">
          <div class="tabs" role="tablist" aria-label="Brief">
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
          {#if row.state === "file_missing"}
            <button
              type="button"
              class="delete"
              onclick={() => void folderState.askDelete(row.moment)}
              ><IconTrash width="12" height="12" />Delete…</button
            >
          {:else if row.state !== null}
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
      <p class="description">{spec.name} · sent when {sentWhen}.</p>
      <div class="path-row">
        <IconFile width="12" height="12" />
        {#if detail.path === null}
          <span class="path faint"
            >No file: bit sends its own text. Write a file for this moment from
            the help panel on Briefs.</span
          >
        {:else}
          <span
            class={["mono", "path", row.state === "file_missing" && "struck"]}
            >{detail.path}</span
          >
          <CopyButton text={detail.path} label="Copy path" words="Copy path" />
        {/if}
      </div>
    </header>

    <div class="columns">
      <div class="main">
        {#if row.storedProblem !== null}
          <!-- A stored text bit's rules no longer pass is not sent (PC review 1, PC-5). -->
          <div class="warning-box" role="status" data-stored-problem>
            <IconWarning width="13" height="13" />
            <span>
              The text bit loaded from this file{row.loadedAt === null
                ? ""
                : ` ${dayText(row.loadedAt)}`} is not sent: {row.storedProblem}.
              bit sends its built-in text for this moment instead (What bit
              sends shows it) until a file that passes is read.
              {#if row.state === "file_missing"}
                Its file is gone from the folder.
              {:else if row.state === "claimed_twice"}
                {row.claimedBy.join(" and ")} both name {row.moment}, so neither
                is used.
              {:else if unusedBecause.length > 0}
                The folder's file is not offered either: {unusedBecause.join(
                  "; ",
                )}.
              {/if}
            </span>
          </div>
        {:else if row.state === "file_missing"}
          <div class="warning-box" role="status">
            <IconWarning width="13" height="13" />
            <span>
              Its file is gone from the folder. bit keeps sending the text
              below, loaded {dayText(row.loadedAt ?? 0)}, until the file comes
              back — under any file name — or you delete bit's copy, which sends
              bit's text again.
            </span>
          </div>
        {:else if row.state === "claimed_twice"}
          <div class="warning-box" role="status">
            <IconWarning width="13" height="13" />
            <span>
              {row.claimedBy.join(" and ")} both name {row.moment}, so neither
              is used. bit sends the text below, loaded {dayText(
                row.loadedAt ?? 0,
              )}, until one changes.
            </span>
          </div>
        {:else if unusedBecause.length > 0}
          <div class="warning-box" role="status">
            <IconWarning width="13" height="13" />
            <span>
              {unusedBecause.join("; ")}. bit sends {row.sending === "stored"
                ? `the text below, loaded ${dayText(row.loadedAt ?? 0)}`
                : "its own text, below: nothing was ever loaded"}, until the
              file is fixed.
            </span>
          </div>
        {/if}

        {#if tab === "file"}
          {#if detail.path !== null}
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
                <span class="key mono">brief</span><span class="value mono"
                  >{row.moment}</span
                >
              </div>
            </section>
          {/if}

          <section class="card body-card" aria-label="Body · the message">
            <div class="card-head">
              <span class="caps"
                >{detail.path === null
                  ? "bit's text · no file"
                  : "Body · the message"}</span
              >
              <span class="faint mono">{n(body.length)} characters</span>
            </div>
            <div class="message mono">
              {#if row.moment === "resumed-session"}
                <p
                  class="bit-line"
                  title="bit writes this line before the file's text, whatever the file says: it marks where the attempt's part of the conversation begins"
                >
                  <IconLock width="10" height="10" />This session now works as
                  attempt …, after attempt …
                  <span class="faint"
                    >· bit's first line, before the file's text</span
                  >
                </p>
              {/if}
              {#each body.split("\n") as line, index (index)}
                <p class="line">
                  {#each pieces(line) as piece, at (at)}
                    {#if piece.kind === "block"}<span class="block-chip"
                        ><IconLock width="10" height="10" />{piece.text}</span
                      >{:else if piece.kind === "var"}<span class="var-chip"
                        >{piece.text}</span
                      >{:else if piece.kind === "unknown"}<span
                        class="unknown-var"
                        title="Not one of this moment's variables: sent as written"
                        >{piece.text}</span
                      >{:else}{piece.text}{/if}
                  {/each}
                </p>
              {/each}
            </div>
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
              onclick={() => void folderState.refresh()}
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
                This bit ships newer text for <span class="mono"
                  >{row.moment}</span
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
            {#each previews as each, index (each.scenario.id)}
              <button
                type="button"
                class={["sample", "pick", index === scenarioIndex && "on"]}
                onclick={() => (scenarioIndex = index)}
                ><span class="sample-tag">Sample</span>{each.scenario
                  .label}</button
              >
            {/each}
          </div>
          <div class="rendered">
            <span class="sample">{preview.scenario.detail}</span>
            <span class="faint"
              >Mock data — previews never read your goals.</span
            >
          </div>
          <p class="caps sends-head">What bit sends · one message</p>
          <p class="faint sends-lead">
            Sent into the session of {spec.fromTo.replace(/^bit → /, "")} as one message,
            inside bit's own tag. Values bit fills are tinted; locked blocks are opened
            up to show their text, where the file places them.
          </p>
          <section class="part">
            <div class="part-head">
              <span class="part-title">{spec.name}</span>
              <span class="faint">{spec.fromTo}</span>
              <span class="grow"></span>
              <span class="faint mono from"
                ><IconFile width="11" height="11" />{row.file === null
                  ? "bit's text"
                  : `from ${row.file}`}</span
              >
            </div>
            <div class="message rendered-message">
              {#if preview.header !== undefined}
                <div class="locked">
                  <div class="locked-head">
                    <span class="strong">bit's first line</span>
                    <span class="faint"
                      >where this attempt's part of the conversation begins</span
                    >
                    <span class="grow"></span>
                    <span class="faint lock"
                      ><IconLock width="10" height="10" />Locked</span
                    >
                  </div>
                  <pre class="mono">{preview.header}</pre>
                </div>
              {/if}
              <div class="segments">
                {#each preview.segments as segment, index (index)}
                  {#if segment.kind === "block"}
                    <div class="locked">
                      <div class="locked-head">
                        <span class="strong mono">B.{segment.block}</span>
                        <span class="faint">bit's text</span>
                        <span class="grow"></span>
                        <span class="faint lock"
                          ><IconLock width="10" height="10" />Locked</span
                        >
                      </div>
                      <pre class="mono">{segment.text}</pre>
                    </div>
                  {:else if segment.kind === "variable"}<span
                      class="filled"
                      title="{`{{ V.${segment.name} }}`}, filled by bit"
                      >{segment.text}</span
                    >{:else}<span class="plain">{segment.text}</span>{/if}
                {/each}
              </div>
            </div>
          </section>
        {/if}
      </div>

      <aside class="side">
        {#if tab === "file"}
          <section>
            <p class="caps">Sent when</p>
            <p class="side-text">{spec.sentWhen}.</p>
          </section>
          <section>
            <p class="caps">From → To</p>
            <p class="side-text">
              {spec.fromTo}, as a message in its session.
            </p>
          </section>
          <section>
            <p class="caps">Variables · bit fills them</p>
            {#if spec.variables.length === 0}
              <p class="side-text">None: the text is sent as written.</p>
            {/if}
            {#each spec.variables as variable (variable.name)}
              <p class="side-text">
                <span class="mono strong">{`{{ V.${variable.name} }}`}</span>
                <span class={["req", variable.required && "on"]}
                  >{variable.required ? "required" : "optional"}</span
                >
              </p>
              <p class="side-text sub">{variable.description}.</p>
            {/each}
          </section>
          <section>
            <p class="caps">Locked blocks · placed once each</p>
            {#if spec.blocks.length === 0}
              <p class="side-text">None for this moment.</p>
            {/if}
            {#each spec.blocks as item (item.id)}
              <p class="side-text">
                <span class="mono strong">{`{{ B.${item.id} }}`}</span>
                <span class="req on">locked</span>
              </p>
              <p class="side-text sub">{item.label}: {item.why}</p>
            {/each}
            {#if row.moment === "resumed-session"}
              <p class="side-text sub">
                bit also writes the message's first line — the attempt the
                session now works as — before the file's text. No file can move
                or forge it.
              </p>
            {/if}
          </section>
          <p class="side-text faint">
            <IconPencil width="11" height="11" /> Read-only. Edit the file in your
            editor, then Refresh.
          </p>
        {:else if preview !== undefined}
          <section>
            <p class="caps">Mock data</p>
            <p class="sample-label">Scenario</p>
            <p class="side-text strong">{preview.scenario.label}</p>
            {#each filled as each (each.name)}
              <p class="sample-label mono">{each.name}</p>
              <p class="side-text strong pre">{each.value}</p>
            {/each}
            <p class="side-text">Values bit fills are tinted in the text.</p>
          </section>
          <section>
            <p class="caps">From → To</p>
            <p class="side-text">
              {spec.fromTo}, as a message in its session. The agent's own system
              prompt and task are on its definition's What bit sends (Agents).
            </p>
          </section>
        {/if}
      </aside>
    </div>

    <footer class="foot">
      <span class="hint"
        ><IconPencil width="12" height="12" />{tab === "file"
          ? "Read-only · bit never edits or deletes this file."
          : row.file === null
            ? "Preview is read-only. Write a file for this moment, then Refresh."
            : `Preview is read-only. Edit ${row.file} in your editor, then Refresh.`}</span
      >
      <CopyButton
        text={tab === "file" || preview === undefined
          ? fileText
          : sentText(preview.segments, preview.header)}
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
  .meter {
    width: 120px;
    height: 4px;
    border-radius: 2px;
    background: var(--bg-layer-02);
    overflow: hidden;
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
  .label.builtin {
    border-style: dashed;
  }
  .message {
    display: flex;
    flex-direction: column;
    padding: 14px 16px;
    background: var(--bg-deep);
    color: var(--text-base);
    font: 400 12px/20px var(--font-mono);
  }
  .line {
    min-height: 20px;
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .var-chip {
    padding: 0 3px;
    border: 1px solid var(--border-strong);
    border-radius: 3px;
    background: var(--bg-layer-02);
  }
  .unknown-var {
    color: var(--text-muted);
  }
  .block-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 0 6px;
    border: 1px dashed var(--border-strong);
    border-radius: 4px;
    background: var(--bg-layer-01);
  }
  .bit-line {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0 0 8px;
    padding: 2px 6px;
    border: 1px dashed var(--border-strong);
    border-radius: 4px;
    color: var(--text-muted);
  }
  .rendered-message {
    gap: 8px;
    font-family: var(--font-sans);
  }
  .segments {
    font: 400 13px/20px var(--font-sans);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .segments .locked {
    margin: 6px 0;
    white-space: normal;
  }
  .filled {
    padding: 0 2px;
    border-radius: 3px;
    background: var(--state-bg-info, var(--bg-layer-02));
    color: var(--text-base);
  }
  .pick {
    border: 1px solid var(--border-base);
    cursor: pointer;
  }
  .pick.on {
    border-color: var(--text-base);
  }
  .req {
    margin-left: 6px;
    padding: 0 5px;
    border: 1px solid var(--border-base);
    border-radius: 3px;
    color: var(--text-faint);
    font: 500 10px/16px var(--font-sans);
  }
  .req.on {
    border-color: var(--border-strong);
    color: var(--text-base);
  }
  .side-text.sub {
    margin-top: -4px;
    color: var(--text-muted);
  }
</style>
