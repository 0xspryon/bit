<script lang="ts">
  /**
   * One agent definition's editor (A10 T3), or one handoff brief's (T4), with its preview
   * (T5) and its checks (T7).
   *
   * **What bit sends, not a system prompt.** bit's text goes in as messages into the session;
   * Claude Code or OpenCode add their own system prompt, tool definitions and CLAUDE.md /
   * AGENTS.md around it. A definition has one tab per moment its role has — Opening,
   * Follow-up, Resume after a restart; a brief has one text.
   *
   * - **The header** holds what cannot change here: the name, the role chip with its lock
   *   (the role sets the tools), the state and the last edit. The description edits in place.
   * - **Edit**: the text as textareas with locked blocks between them (`TemplateEdit`), the
   *   variables the moment can use (click to insert at the cursor) and, for a definition,
   *   the role's tools, read-only and generated from the role's tool list — never from the
   *   prompt, so a prompt cannot grant itself a tool.
   * - **Preview**: the draft rendered against mock data (`TemplatePreview`).
   * - **Anything flagged blocks saving** (T7): a missing required variable, an empty prompt.
   *   An unknown variable is plain text, not a warning. A save over another tab's is blocked
   *   until Reload or Compare.
   * - **No versions.** Save replaces the text; Reset and Use bit's new text overwrite it with
   *   bit's. There is nothing to go back to.
   *
   * **Fix 1:** the moment tabs follow the ARIA tab pattern (L6); focus returns to the control
   * used, or to the heading when the form is re-read, never to the page (L7); a record whose
   * stored text cannot be read is shown read-only with the reason and Reset (L3); "Use bit's
   * new text" takes bit's text for the changed parts only (L10); below about 1200 px the
   * side panel goes under the text (M4, a container query on the body); in Preview the side
   * panel is "Filled from mock data" and the size breakdown (T5).
   *
   * A custom challenger or worker (goal-loop slices 4a, 5b) has no Reset: it has no built-in text. Its
   * **··· menu** holds Archive, or Restore once archived (T8; slice 4a fix 1, decision 5):
   * the same dialog as the Agents row, and the record is taken in place, so an unsaved draft
   * stays and focus comes back to the menu's button. Hidden this slice: **Duplicate** (New
   * agent definition on Agents does it).
   */
  import type { PromptTemplate } from "@bit/contracts";
  import {
    builtInBrief,
    builtInDefinition,
    briefScenarios,
    definitionScenarios,
    normalise,
    placeholder,
    render,
    roleSpec,
    spellsReservedTag,
    validate,
    type BitMessageKind,
    type PreviewScenario,
    type TemplateProblem,
    type TemplateSpec,
  } from "@bit/prompts";
  import { onMount, tick } from "svelte";

  import { IconLock } from "../icons";
  import {
    agoLabel,
    dayLabel,
    differs,
    editorName,
    missingVariables,
    plainText,
    previewSize,
    problemMessage,
    promptStateLabel,
    variableTag,
  } from "../promptEditor";
  import { changedParts, type PromptItem } from "../prompts.svelte";
  import type { App } from "../app.svelte";
  import Banner from "./Banner.svelte";
  import Button from "./Button.svelte";
  import ArchiveDefinitionDialog from "./ArchiveDefinitionDialog.svelte";
  import ConfirmAction from "./ConfirmAction.svelte";
  import MenuButton from "./MenuButton.svelte";
  import TemplateEdit from "./TemplateEdit.svelte";
  import TemplatePreview from "./TemplatePreview.svelte";

  let { app, item }: { app: App; item: PromptItem } = $props();

  /** One tab: a definition's moment, or a brief's one text. */
  interface Tab {
    readonly key: string;
    readonly label: string;
    readonly spec: TemplateSpec;
    readonly kind: BitMessageKind;
    /** The text in use: this target's edit, or bit's. */
    readonly saved: PromptTemplate;
    readonly scenarios: readonly PreviewScenario[];
    readonly emptyPlaceholder: string;
  }

  const tabsOf = (record: PromptItem): readonly Tab[] => {
    if (record.kind === "brief") {
      const brief = builtInBrief(record.detail.id);
      if (brief === undefined) return [];
      return [
        {
          key: "brief",
          label: "Brief",
          spec: brief,
          kind: brief.kind,
          saved: record.detail.text,
          scenarios: briefScenarios(brief.id),
          emptyPlaceholder: "Write what this brief should say…",
        },
      ];
    }
    // A custom challenger or worker has its role's built-in moments, variables and blocks
    // (the role's id is its built-in's: `challenger`, `worker`).
    const definition = builtInDefinition(
      record.detail.custom ? record.detail.role : record.detail.id,
    );
    return (definition?.moments ?? []).map((moment) => ({
      key: moment.moment,
      label: moment.label,
      spec: moment,
      kind: moment.kind,
      saved: record.detail.moments[moment.moment] ?? moment.builtIn,
      scenarios: definitionScenarios(record.detail.id, moment.moment),
      emptyPlaceholder:
        moment.emptyAllowed === true
          ? "Nothing: the operator's message goes as they wrote it. Text here goes above every later message."
          : "Write what this agent should do…",
    }));
  };

  let prompts = $derived(app.prompts);
  let tabs = $derived(tabsOf(item));
  let definition = $derived(
    item.kind === "definition"
      ? builtInDefinition(
          item.detail.custom ? item.detail.role : item.detail.id,
        )
      : undefined,
  );
  let brief = $derived(
    item.kind === "brief" ? builtInBrief(item.detail.id) : undefined,
  );
  let savedDescription = $derived(
    item.kind === "definition" ? item.detail.description : "",
  );

  // svelte-ignore state_referenced_locally
  let drafts = $state<Record<string, PromptTemplate>>(
    Object.fromEntries(tabsOf(item).map((tab) => [tab.key, tab.saved])),
  );
  // svelte-ignore state_referenced_locally
  let description = $state(
    item.kind === "definition" ? item.detail.description : "",
  );
  // svelte-ignore state_referenced_locally
  let tabKey = $state(tabsOf(item)[0]?.key ?? "");
  let mode = $state<"edit" | "preview">("edit");
  /** The preview's scenario, by id: the side panel's "Filled from mock data" reads it. */
  let chosen = $state("");
  let heading: HTMLElement | undefined = $state();
  let reloadButton: HTMLElement | undefined = $state();
  let saveWrap: HTMLElement | undefined = $state();
  let tabButtons: Record<string, HTMLButtonElement | undefined> = $state({});
  /** The form is re-read after every write and Reload: focus goes to its heading (L7). */
  onMount(() => {
    if (prompts.focusHeading) {
      prompts.focusHeading = false;
      heading?.focus();
    }
  });
  let confirming = $state<"" | "reset" | "new-text">("");
  /** The ··· menu's Archive dialog is open (T8). */
  let archiving = $state(false);
  /** Why the ··· menu's Archive or Restore was refused, shown under the header. */
  let menuDetail = $state("");
  let custom = $derived(item.kind === "definition" && item.detail.custom);
  let archived = $derived(item.kind === "definition" && item.detail.archived);
  const restore = async (): Promise<void> => {
    if (item.kind !== "definition") return;
    menuDetail = "";
    const done = await prompts.archiveDefinition(
      app.viewTargetId,
      item.detail.id,
      item.detail.version,
      false,
    );
    if (!done) menuDetail = prompts.indexActionDetail;
  };
  let editor: TemplateEdit | undefined = $state();

  let tab = $derived(tabs.find((each) => each.key === tabKey) ?? tabs[0]);
  let draft = $derived<PromptTemplate>(
    tab === undefined ? [] : (drafts[tab.key] ?? tab.saved),
  );

  const problemsOfTab = (each: Tab): readonly TemplateProblem[] =>
    validate(drafts[each.key] ?? each.saved, each.spec);
  let problems = $derived(tab === undefined ? [] : problemsOfTab(tab));
  let missing = $derived(missingVariables(problems));
  let descriptionProblem = $derived(
    item.kind !== "definition"
      ? ""
      : description.trim() === ""
        ? "The description is empty. It is the one line lists and pickers show."
        : spellsReservedTag(description)
          ? "The description spells <bit_message, bit's own tag. Only the app writes it."
          : "",
  );
  /** Why this target's stored text cannot be read, when it cannot: then nothing is editable. */
  let unreadable = $derived(item.detail.unreadable);
  /** Each moment's state, for a definition: a tab whose text bit has changed says so. */
  let partState = $derived(
    new Map(
      item.kind === "definition"
        ? item.detail.parts.map((part) => [part.part, part.state])
        : [],
    ),
  );
  let errorCount = $derived(
    tabs.reduce((sum, each) => sum + problemsOfTab(each).length, 0) +
      (descriptionProblem === "" ? 0 : 1),
  );
  let dirty = $derived(
    tabs.some((each) =>
      differs(drafts[each.key] ?? each.saved, each.saved, each.spec),
    ) ||
      (item.kind === "definition" && description !== savedDescription),
  );

  let recordState = $derived(item.detail.state);
  let role = $derived(
    item.kind === "definition" ? item.detail.role : undefined,
  );
  let pageLabel = $derived(item.kind === "definition" ? "Agents" : "Briefs");
  let page = $derived<"agents" | "briefs">(
    item.kind === "definition" ? "agents" : "briefs",
  );

  /** The planner round's sample brief, for the main agent's opening count (T5). */
  const roundBriefChars = (): number => {
    const roundBrief = builtInBrief("planner-round");
    const sample = briefScenarios("planner-round")[0];
    return roundBrief === undefined || sample === undefined
      ? 0
      : render(roundBrief.builtIn, roundBrief, sample.values).length;
  };
  let briefing = $derived<
    | { readonly kind: "variable" }
    | { readonly kind: "after"; readonly chars: number }
    | undefined
  >(
    tab?.kind !== "planner-round"
      ? undefined
      : item.kind === "brief"
        ? { kind: "variable" }
        : { kind: "after", chars: roundBriefChars() },
  );

  let compare = $derived(prompts.compare);
  /** The saved text of the open tab, as Compare read it. */
  let compareSaved = $derived.by((): PromptTemplate | undefined => {
    if (compare === undefined || tab === undefined) return undefined;
    if (compare.kind === "brief") return compare.detail.text;
    const key = tab.key as "opening" | "followUp" | "resume";
    return compare.detail.moments[key] ?? compare.detail.builtIn[key] ?? [];
  });

  const setDraft = (next: PromptTemplate): void => {
    if (tab === undefined) return;
    drafts = { ...drafts, [tab.key]: next };
    acknowledgeEdit();
  };

  /** An edit puts away a saved line or a refusal of the checks; a conflict stays. */
  const acknowledgeEdit = (): void => {
    if (prompts.saved !== "") prompts.saved = "";
    if (prompts.refusal !== undefined) prompts.refusal = undefined;
  };

  /** Inserts a variable at the cursor, switching to Edit first. */
  const insertVariable = async (name: string): Promise<void> => {
    if (mode !== "edit") {
      mode = "edit";
      await tick();
    }
    await editor?.insert(placeholder(name));
  };

  const save = async (): Promise<void> => {
    if (item.kind === "brief") {
      const only = tabs[0];
      if (only === undefined) return;
      await prompts.saveBrief(
        normalise(drafts[only.key] ?? only.saved, only.spec),
      );
      return;
    }
    await prompts.saveDefinition({
      description: description.trim(),
      moments: Object.fromEntries(
        tabs.map((each) => [
          each.key,
          normalise(drafts[each.key] ?? each.saved, each.spec),
        ]),
      ),
    });
  };

  let saveDisabled = $derived(
    prompts.saving ||
      prompts.blocked ||
      errorCount > 0 ||
      !dirty ||
      unreadable !== null,
  );
  let saveTitle = $derived(
    prompts.blocked
      ? "Saved in another tab since you opened it: Reload or Compare first"
      : errorCount > 0
        ? `Fix ${String(errorCount)} ${errorCount === 1 ? "error" : "errors"} to save`
        : !dirty
          ? "Nothing to save"
          : undefined,
  );
  const now = Date.now();

  /** Save, then focus: a conflict puts it on Reload; success re-reads the form (heading). */
  const saveAndFocus = async (): Promise<void> => {
    await save();
    await tick();
    if (prompts.conflict !== undefined)
      reloadButton?.querySelector("button")?.focus();
    else if (prompts.refusal !== undefined)
      saveWrap?.querySelector("button")?.focus();
  };

  /** Compare, then focus Save — which now keeps your text — or the heading if Save is off. */
  const compareAndFocus = async (): Promise<void> => {
    await prompts.startCompare();
    await tick();
    const button = saveWrap?.querySelector("button");
    if (button !== null && button !== undefined && !button.disabled)
      button.focus();
    else heading?.focus();
  };

  /** The ARIA tab pattern's keys: arrows move and select, Home and End jump (L6). */
  const tabKeydown = (event: KeyboardEvent, index: number): void => {
    const last = tabs.length - 1;
    const to =
      event.key === "ArrowRight"
        ? index === last
          ? 0
          : index + 1
        : event.key === "ArrowLeft"
          ? index === 0
            ? last
            : index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : undefined;
    if (to === undefined) return;
    event.preventDefault();
    const next = tabs[to];
    if (next === undefined) return;
    tabKey = next.key;
    tabButtons[next.key]?.focus();
  };

  /** "Opening is the session's first message · …", for however many tabs there are. */
  let tabsNote = $derived(
    tabs.length === 1
      ? "The session's first message"
      : tabs.length === 2
        ? `Opening is the session's first message · ${tabs[1]?.label ?? "the other"} is a later message into it`
        : "Opening is the session's first message · the others are later messages into it",
  );

  /** The side panel in Preview (T5): each variable and what the sample fills it with. */
  let previewScenario = $derived(
    tab === undefined
      ? undefined
      : (tab.scenarios.find((each) => each.id === chosen) ?? tab.scenarios[0]),
  );
  let preview = $derived(
    tab === undefined
      ? undefined
      : previewSize({
          template: draft,
          spec: tab.spec,
          kind: tab.kind,
          scenario: previewScenario,
          briefing,
        }),
  );
  const shortValue = (value: string): string => {
    const line = value.replace(/\s+/g, " ").trim();
    return line === ""
      ? "(empty: the line is left out)"
      : line.length > 80
        ? `${line.slice(0, 79)}…`
        : line;
  };
  const count = (value: number): string => value.toLocaleString("en-US");
</script>

<div class="page">
  <header class="head">
    <a
      class="back"
      href={app.targetSettingsHref(page)}
      onclick={(event) => {
        event.preventDefault();
        app.openTargetSettings(page);
      }}>← {pageLabel}</a
    >
    <div class="title-row">
      {#if item.kind === "definition"}
        <h1 class="mono" tabindex="-1" bind:this={heading}>{item.detail.id}</h1>
        <span
          class="chip role"
          title="The role sets the tools. It can't be changed here."
          ><IconLock width="11" height="11" />{roleSpec(item.detail.role)
            .label}</span
        >
      {:else}
        <h1 tabindex="-1" bind:this={heading}>
          {brief?.name ?? item.detail.id}
        </h1>
        <span class="chip">Handoff brief</span>
      {/if}
      <span class={["chip", "state", archived ? "archived" : recordState]}
        >{custom
          ? archived
            ? "Archived"
            : "Custom"
          : promptStateLabel(recordState)}</span
      >
      {#if item.detail.editedAt !== null && recordState !== "built_in"}
        <span class="edited"
          >Edited {dayLabel(item.detail.editedAt)} · {editorName(
            item.detail.editedBy,
          )}</span
        >
      {/if}
      <span class="spacer"></span>
      {#if tabs.length > 0}
        <div class="switch" role="group" aria-label="Edit or preview">
          <button
            type="button"
            class={["seg", mode === "edit" && "on"]}
            aria-pressed={mode === "edit"}
            onclick={() => (mode = "edit")}>Edit</button
          >
          <button
            type="button"
            class={["seg", mode === "preview" && "on"]}
            aria-pressed={mode === "preview"}
            onclick={() => (mode = "preview")}>Preview</button
          >
        </div>
      {/if}
      {#if custom}
        <MenuButton
          label={`More actions for ${item.detail.id}`}
          triggerClass="more"
          align="end"
          width={200}
          items={[
            archived
              ? {
                  id: "restore",
                  label: "Restore",
                  hint: "Back in pickers and new chains",
                  disabled: prompts.indexBusy !== "",
                }
              : {
                  id: "archive",
                  label: "Archive",
                  hint: "Hidden from pickers; keeps running where used",
                  disabled: prompts.indexBusy !== "",
                },
          ]}
          onpick={(id) => {
            menuDetail = "";
            if (id === "archive") archiving = true;
            else void restore();
          }}
        >
          {#snippet trigger()}<span aria-hidden="true">···</span>{/snippet}
        </MenuButton>
      {/if}
    </div>
    {#if menuDetail !== ""}
      <p class="field-error" role="alert">{menuDetail}</p>
    {/if}
    {#if item.kind === "definition"}
      <input
        class="description"
        aria-label="Description"
        readonly={unreadable !== null}
        value={description}
        oninput={(event) => {
          description = event.currentTarget.value;
          acknowledgeEdit();
        }}
      />
      {#if descriptionProblem !== ""}
        <p class="field-error">{descriptionProblem}</p>
      {/if}
    {:else if brief !== undefined}
      <p class="purpose">{brief.description}</p>
      <dl class="moment">
        <div>
          <dt>Sent when</dt>
          <dd>{brief.sentWhen}</dd>
        </div>
        <div>
          <dt>From → To</dt>
          <dd>{brief.fromTo}</dd>
        </div>
      </dl>
    {/if}
  </header>

  <div class="body">
    {#if unreadable !== null}
      <Banner tone="danger">
        <strong>This target's stored text can't be read by this build.</strong>
        {unreadable}. Its messages are refused until it is reset, so nothing
        here can be edited: Reset to built-in puts bit's text back.
      </Banner>
    {:else if recordState === "changed"}
      <Banner tone="warning">
        bit's text changed since your edit: bit updated its built-in text{item.kind ===
          "definition" && changedParts(item.detail.parts).length > 0
          ? ` for ${changedParts(item.detail.parts)
              .map((part) =>
                part === "description"
                  ? "the description"
                  : (tabs.find((each) => each.key === part)?.label ?? part),
              )
              .join(", ")}`
          : ""}. Your edit stays in use until you switch to bit's new text.
      </Banner>
    {/if}

    {#if prompts.conflict !== undefined}
      <div class="conflict" role="alert">
        <p>
          <strong>This was saved in another tab since you opened it</strong>
          {#if prompts.conflict.savedAt !== null}
            · {agoLabel(prompts.conflict.savedAt, now)}, by {editorName(
              prompts.conflict.savedBy,
            )}.
          {/if}
          {compare === undefined
            ? "Saving now would overwrite those changes."
            : "Below, your unsaved text beside the saved text. Save keeps yours."}
        </p>
        <div class="conflict-actions">
          <span class="focus-wrap" bind:this={reloadButton}>
            <Button
              size="sm"
              variant="outline"
              onclick={() => void prompts.reload()}>Reload</Button
            >
          </span>
          {#if compare === undefined}
            <Button
              size="sm"
              variant="outline"
              onclick={() => void compareAndFocus()}>Compare</Button
            >
          {/if}
        </div>
        <p class="conflict-help">
          Reload loads the saved text and drops your unsaved edits. Compare
          shows your unsaved text beside the saved text; from there, Save keeps
          yours.
        </p>
      </div>
    {/if}

    {#if prompts.refusal !== undefined}
      <Banner tone="danger">
        {prompts.refusal.detail}
        {#if prompts.refusal.problems.length > 0}
          <ul class="server-problems">
            {#each prompts.refusal.problems as problem, index (index)}
              <li>{problem.message}</li>
            {/each}
          </ul>
        {/if}
      </Banner>
    {/if}

    {#if tabs.length === 0}
      <div class="no-moments">
        <p>
          {definition?.noMomentsNote ??
            "bit sends this agent no text of its own."}
        </p>
        {#if role === "worker"}
          <a
            href={app.targetSettingsHref("briefs", "worker-attempt")}
            onclick={(event) => {
              event.preventDefault();
              app.openTargetSettings("briefs", "worker-attempt");
            }}>Open the Worker attempt brief</a
          >
        {/if}
      </div>
    {:else}
      {#if item.kind === "definition" && role === "worker"}
        <!-- What follows a worker's opening (slice 5b): the brief says what to test. -->
        <p class="worker-note">
          Sent first in a worker's first message, then the
          <a
            href={app.targetSettingsHref("briefs", "worker-attempt")}
            onclick={(event) => {
              event.preventDefault();
              app.openTargetSettings("briefs", "worker-attempt");
            }}>Worker attempt brief</a
          >
          — or the Next-worker handoff when it continues an intent's chain. The role
          sets its tools, whatever this text says: {roleSpec(
            "worker",
          ).tools.join(", ")}.
        </p>
      {/if}
      {#if item.kind === "definition"}
        <div class="tabs" role="tablist" aria-label="Moments">
          {#each tabs as each, index (each.key)}
            {@const errors = problemsOfTab(each).length}
            {@const selected = tab?.key === each.key}
            <button
              type="button"
              role="tab"
              id={`moment-tab-${each.key}`}
              aria-controls={`moment-panel-${each.key}`}
              tabindex={selected ? 0 : -1}
              class={["tab", selected && "on"]}
              aria-selected={selected}
              bind:this={tabButtons[each.key]}
              onclick={() => (tabKey = each.key)}
              onkeydown={(event) => tabKeydown(event, index)}
              >{each.label}{#if partState.get(each.key as "opening") === "changed"}<span
                  class="tab-changed"
                  title="bit's text changed since your edit">bit changed</span
                >{/if}{#if errors > 0}<span
                  class="tab-errors"
                  aria-label={`${String(errors)} ${errors === 1 ? "error" : "errors"}`}
                  >{errors}</span
                >{/if}</button
            >
          {/each}
        </div>
        <p class="tabs-note">{tabsNote}</p>
        <!-- Every tab's aria-controls resolves: the unselected tabs' panels are present
             and hidden; the selected one is the panel below. -->
        {#each tabs as each (each.key)}
          {#if tab?.key !== each.key}
            <div
              role="tabpanel"
              id={`moment-panel-${each.key}`}
              aria-labelledby={`moment-tab-${each.key}`}
              hidden
            ></div>
          {/if}
        {/each}
      {/if}

      <div
        class="panel-body"
        role={item.kind === "definition" ? "tabpanel" : undefined}
        id={tab === undefined ? undefined : `moment-panel-${tab.key}`}
        aria-labelledby={item.kind === "definition" && tab !== undefined
          ? `moment-tab-${tab.key}`
          : undefined}
      >
        {#if mode === "edit" && problems.length > 0}
          <div class="errors" role="alert">
            <p class="errors-title">
              {problems.length}
              {problems.length === 1 ? "error" : "errors"}
            </p>
            <ul>
              {#each problems as problem, index (index)}
                <li>
                  {problemMessage(
                    problem,
                    tab?.spec ?? { variables: [], blocks: [] },
                  )}
                  {#if problem.kind === "missing_variable"}
                    <Button
                      size="sm"
                      variant="outline"
                      onclick={() => void insertVariable(problem.name)}
                      >Insert at cursor</Button
                    >
                  {/if}
                </li>
              {/each}
            </ul>
          </div>
        {/if}

        {#if tab !== undefined}
          <div class="columns">
            <section class="main" aria-label={`What bit sends · ${tab.label}`}>
              {#if compare !== undefined && compareSaved !== undefined}
                <div class="compare">
                  <div>
                    <p class="compare-title">Your unsaved text</p>
                    <pre class="compare-text">{plainText(draft, tab.spec)}</pre>
                  </div>
                  <div>
                    <p class="compare-title">
                      Saved text{#if compare.detail.editedAt !== null}
                        · {dayLabel(compare.detail.editedAt)}, by {editorName(
                          compare.detail.editedBy,
                        )}{/if}
                    </p>
                    <pre class="compare-text">{plainText(
                        compareSaved,
                        tab.spec,
                      )}</pre>
                  </div>
                </div>
              {/if}
              {#if mode === "edit"}
                <div class="bar">
                  <span class="bar-title">What bit sends · {tab.label}</span>
                  <span class="bar-count mono"
                    >{draft
                      .reduce(
                        (sum, part) =>
                          sum + (part.kind === "text" ? part.text.length : 0),
                        0,
                      )
                      .toLocaleString("en-US")} characters · {draft.filter(
                      (part) => part.kind === "block",
                    ).length} locked {draft.filter(
                      (part) => part.kind === "block",
                    ).length === 1
                      ? "block"
                      : "blocks"}</span
                  >
                </div>
                <TemplateEdit
                  bind:this={editor}
                  template={draft}
                  spec={tab.spec}
                  label={tab.label}
                  emptyPlaceholder={tab.emptyPlaceholder}
                  readonly={unreadable !== null}
                  onchange={setDraft}
                />
              {:else}
                <TemplatePreview
                  template={draft}
                  spec={tab.spec}
                  kind={tab.kind}
                  scenarios={tab.scenarios}
                  title={`What bit sends · ${tab.label}`}
                  ceiling={briefing === undefined
                    ? undefined
                    : app.goalSettings.briefingCeiling}
                  {briefing}
                  bind:chosen
                />
                <p class="readonly">
                  Preview is read-only. Switch to Edit to change the prompt.
                </p>
              {/if}
            </section>

            <aside class="side">
              {#if mode === "preview" && preview !== undefined}
                <section class="panel" aria-label="Filled from mock data">
                  <p class="panel-title caps">Filled from mock data</p>
                  {#if tab.spec.variables.length === 0}
                    <p class="panel-note">This text takes no variables.</p>
                  {:else}
                    <ul class="filled">
                      {#each tab.spec.variables as variable (variable.name)}
                        <li>
                          <span class="var static"
                            >{placeholder(variable.name)}</span
                          >
                          <span class="filled-value"
                            >{shortValue(
                              preview.values.variables[variable.name] ?? "",
                            )}</span
                          >
                        </li>
                      {/each}
                    </ul>
                    <p class="panel-note">
                      Filled values are tinted in the text.
                    </p>
                  {/if}
                </section>
                <section class="panel" aria-label="Size">
                  <p class="panel-title caps">Size</p>
                  <dl class="size">
                    <div>
                      <dt>
                        {briefing === undefined
                          ? "What bit sends"
                          : "Prompt and locked blocks"}
                      </dt>
                      <dd class="mono">
                        {count(preview.total - preview.briefingChars)}
                      </dd>
                    </div>
                    {#if briefing !== undefined}
                      <div>
                        <dt>Round brief (sample)</dt>
                        <dd class="mono">{count(preview.briefingChars)}</dd>
                      </div>
                    {/if}
                  </dl>
                  {#if briefing !== undefined}
                    <p class="panel-note">
                      {app.goalSettings.briefingCeiling === undefined
                        ? "Ceiling set by the server"
                        : `Ceiling ${count(app.goalSettings.briefingCeiling)} characters · set by the server`}
                    </p>
                    <p class="panel-note">
                      Over the ceiling the planner brief is refused, not cut:
                      too large to send — the planner never reasons from a gap
                      it can't see.
                    </p>
                  {:else}
                    <p class="panel-note">
                      Counts only what bit sends; the harness adds its own
                      system prompt and tools.
                    </p>
                  {/if}
                </section>
              {:else}
                <section class="panel" aria-label="Variables">
                  <p class="panel-title">
                    Variables · {item.kind === "definition"
                      ? roleSpec(item.detail.role).label.toLowerCase()
                      : "this brief"}
                  </p>
                  {#if tab.spec.variables.length === 0}
                    <p class="panel-note">This text takes no variables.</p>
                  {:else}
                    <ul class="variables">
                      {#each tab.spec.variables as variable (variable.name)}
                        {@const tag = variableTag(variable, missing)}
                        <li>
                          <button
                            type="button"
                            class="var"
                            title="Insert at the cursor"
                            onclick={() => void insertVariable(variable.name)}
                            >{placeholder(variable.name)}</button
                          >
                          <span
                            class={[
                              "var-tag",
                              tag === "required · missing" && "missing",
                            ]}>{tag}</span
                          >
                          <span class="var-description"
                            >{variable.description}</span
                          >
                        </li>
                      {/each}
                    </ul>
                    <p class="panel-note">Click to insert at the cursor.</p>
                  {/if}
                </section>
                {#if role !== undefined}
                  <section class="panel" aria-label="Tools this role gets">
                    <p class="panel-title">Tools this role gets</p>
                    {#if roleSpec(role).tools.length === 0}
                      <p class="panel-note">None.</p>
                    {:else}
                      <ul class="tools">
                        {#each roleSpec(role).tools as tool (tool)}
                          <li class="mono">{tool}</li>
                        {/each}
                      </ul>
                    {/if}
                    <p class="panel-note">
                      Generated from the role's tool list.
                    </p>
                  </section>
                {/if}
              {/if}
            </aside>
          </div>
        {/if}
      </div>
    {/if}

    {#if tabs.length === 0 && role !== undefined}
      <section class="panel tools-only" aria-label="Tools this role gets">
        <p class="panel-title">Tools this role gets</p>
        <ul class="tools">
          {#each roleSpec(role).tools as tool (tool)}
            <li class="mono">{tool}</li>
          {/each}
        </ul>
        <p class="panel-note">Generated from the role's tool list.</p>
      </section>
    {/if}
  </div>

  <footer class="foot">
    <span class="foot-line" role="status">
      {#if prompts.saved !== "" && !dirty}
        {prompts.saved}
      {:else if errorCount > 0}
        Fix {errorCount}
        {errorCount === 1 ? "error" : "errors"} to save.
      {:else if dirty}
        <strong>Unsaved changes</strong> · saving replaces the current text. {item.kind ===
        "definition"
          ? "Each goal's next message uses it."
          : "The next brief sent uses it."}
      {/if}
    </span>
    {#if recordState !== "built_in" && !(item.kind === "definition" && item.detail.custom)}
      <Button
        variant="outline"
        disabled={prompts.saving}
        onclick={() => (confirming = "reset")}>Reset to built-in</Button
      >
    {/if}
    {#if recordState === "changed"}
      <Button
        variant="outline"
        disabled={prompts.saving}
        onclick={() => (confirming = "new-text")}>Use bit's new text</Button
      >
    {/if}
    <span class="focus-wrap" bind:this={saveWrap}>
      <Button
        variant="primary"
        loading={prompts.saving && confirming === ""}
        disabled={saveDisabled}
        title={unreadable !== null
          ? "This text can't be read: reset it to bit's text first"
          : saveTitle}
        onclick={() => void saveAndFocus()}>Save</Button
      >
    </span>
  </footer>

  {#if confirming !== ""}
    <ConfirmAction
      title={confirming === "reset"
        ? "Reset to built-in?"
        : "Use bit's new text?"}
      confirmLabel={confirming === "reset"
        ? "Reset to built-in"
        : "Use bit's new text"}
      workingLabel="Putting bit's text back…"
      working={prompts.saving}
      onconfirm={async () => {
        const which = confirming;
        await prompts.resetItem(
          which === "reset"
            ? "Reset to bit's text."
            : "bit's new text is in use.",
          // Use bit's new text takes bit's text for the parts bit changed, and keeps the
          // rest of the edit (fix 1, L10). Reset takes it for everything.
          which === "new-text" && item.kind === "definition"
            ? changedParts(item.detail.parts)
            : undefined,
        );
        confirming = "";
      }}
      oncancel={() => (confirming = "")}
    >
      {#snippet body()}
        <p class="confirm">
          {confirming === "new-text" && item.kind === "definition"
            ? "This takes bit's new text for the parts bit changed; the rest of your edit stays"
            : `This overwrites the current text with bit's text${item.kind === "definition" ? ", every moment and the description" : ""}`}.
          No version is kept: your edit is gone, and the next message bit sends
          uses bit's text.{dirty ? " Your unsaved changes go too." : ""}
        </p>
      {/snippet}
    </ConfirmAction>
  {/if}
</div>

{#if archiving && item.kind === "definition"}
  <ArchiveDefinitionDialog
    {app}
    id={item.detail.id}
    version={item.detail.version}
    oncancel={() => (archiving = false)}
    ondone={() => (archiving = false)}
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
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 18px var(--edge) 16px;
    border-bottom: 1px solid var(--border-muted);
  }
  .back {
    align-self: flex-start;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
    text-decoration: none;
  }
  .back:hover {
    color: var(--text-muted);
    text-decoration: underline;
  }
  .title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 10px;
  }
  h1 {
    margin: 0;
    color: var(--text-base);
    font: 600 20px/26px var(--font-sans);
    letter-spacing: -0.01em;
  }
  h1.mono,
  .mono {
    font-family: var(--font-mono);
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border: 1px solid var(--border-muted);
    border-radius: 999px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .chip.state.edited {
    color: var(--text-base);
  }
  .chip.state.changed {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
  }
  .edited {
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .spacer {
    flex: 1;
  }
  .title-row :global(.more) {
    padding: 2px 10px;
    border: 1px solid var(--border-muted);
    border-radius: 8px;
    background: none;
    color: var(--text-muted);
    font: 600 14px/22px var(--font-sans);
    letter-spacing: 0.08em;
    cursor: pointer;
  }
  .title-row :global(.more:hover) {
    color: var(--text-base);
  }
  .title-row :global(.more:focus-visible) {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .chip.archived {
    border-style: dashed;
  }
  .switch {
    display: inline-flex;
    padding: 2px;
    border: 1px solid var(--border-muted);
    border-radius: 8px;
  }
  .seg {
    padding: 4px 12px;
    border: none;
    border-radius: 6px;
    background: none;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .seg.on {
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  .seg:focus-visible,
  .tab:focus-visible,
  .var:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .description {
    max-width: 900px;
    padding: 4px 6px;
    margin-left: -6px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: none;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .description:hover {
    border-color: var(--border-muted);
  }
  .description:focus-visible {
    border-color: var(--border-focus);
    outline: 1px solid var(--border-focus);
    color: var(--text-base);
  }
  .field-error {
    margin: 0;
    color: var(--state-fg-danger);
    font: 400 12px/16px var(--font-sans);
  }
  .purpose {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .moment {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 24px;
    margin: 0;
    font: 400 12px/16px var(--font-sans);
  }
  .moment div {
    display: flex;
    gap: 6px;
  }
  .moment dt {
    color: var(--text-faint);
  }
  .moment dd {
    margin: 0;
    color: var(--text-base);
  }
  .body {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 12px;
    min-height: 0;
    padding: 16px var(--edge) 20px;
    overflow: auto;
    /* The layout follows the room the body has, not the window: the sidebars take some. */
    container-type: inline-size;
  }
  .panel-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }
  h1:focus {
    outline: none;
  }
  h1:focus-visible {
    border-radius: 4px;
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
  }
  .focus-wrap {
    display: contents;
  }
  .tab-changed {
    padding: 0 6px;
    border-radius: 999px;
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
    font: 500 11px/16px var(--font-sans);
  }
  .caps {
    color: var(--text-faint);
    font-size: 11px;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .filled {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .filled li {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    min-width: 0;
  }
  .var.static {
    cursor: default;
  }
  .filled-value {
    max-width: 100%;
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .size {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    font: 400 12px/16px var(--font-sans);
  }
  .size div {
    display: flex;
    justify-content: space-between;
    gap: 8px;
  }
  .size dt {
    color: var(--text-muted);
  }
  .size dd {
    margin: 0;
    color: var(--text-base);
  }
  .conflict {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 14px;
    border: 1px solid var(--state-border-warning);
    border-radius: 8px;
    background: var(--state-bg-warning);
    color: var(--text-base);
    font: 400 13px/19px var(--font-sans);
  }
  .conflict p {
    margin: 0;
  }
  .conflict-actions {
    display: flex;
    gap: 8px;
  }
  .conflict-help {
    color: var(--text-muted);
    font-size: 12px;
  }
  .server-problems {
    margin: 6px 0 0;
    padding-left: 18px;
  }
  .no-moments {
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-width: 720px;
    padding: 14px 16px;
    border: 1px dashed var(--border-strong);
    border-radius: 10px;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .no-moments p {
    margin: 0;
  }
  .worker-note {
    max-width: 720px;
    margin: 0 0 12px;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .no-moments a {
    color: var(--text-base);
  }
  .tabs {
    display: flex;
    gap: 4px;
    border-bottom: 1px solid var(--border-muted);
  }
  .tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 8px 10px;
    margin-bottom: -1px;
    border: none;
    border-bottom: 2px solid transparent;
    background: none;
    color: var(--text-muted);
    font: 500 13px/18px var(--font-sans);
    cursor: pointer;
  }
  .tab.on {
    border-bottom-color: var(--text-base);
    color: var(--text-base);
  }
  .tab-errors {
    min-width: 16px;
    padding: 0 4px;
    border-radius: 999px;
    background: var(--state-bg-danger);
    color: var(--state-fg-danger);
    font: 600 11px/16px var(--font-sans);
    text-align: center;
  }
  .tabs-note {
    margin: -4px 0 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .errors {
    padding: 10px 14px;
    border: 1px solid var(--state-border-danger);
    border-radius: 8px;
    background: var(--state-bg-danger);
    color: var(--text-base);
    font: 400 13px/19px var(--font-sans);
  }
  .errors-title {
    margin: 0 0 4px;
    color: var(--state-fg-danger);
    font-weight: 600;
  }
  .errors ul {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .errors li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .columns {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 280px;
    gap: 20px;
    align-items: start;
  }
  /*
   * Below about 1200 px of window (the body is the window less the sidebar and the settings
   * nav), the side panel goes under the text so the text column has the full width (fix 1,
   * M4): at 1024 px a 280 px panel left the text a column too narrow for its own chips.
   */
  @container (max-width: 860px) {
    .columns {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .main {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 12px;
  }
  .bar-title {
    flex: 1;
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
  }
  .bar-count {
    color: var(--text-faint);
    font-size: 12px;
  }
  .readonly {
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .compare {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }
  .compare-title {
    margin: 0 0 4px;
    color: var(--text-muted);
    font: 600 12px/16px var(--font-sans);
  }
  .compare-text {
    max-height: 320px;
    margin: 0;
    padding: 8px 10px;
    overflow: auto;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 400 12px/18px var(--font-mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .side {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .panel {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 14px;
    border: 1px solid var(--border-muted);
    border-radius: 10px;
  }
  .tools-only {
    max-width: 720px;
  }
  .panel-title {
    margin: 0;
    color: var(--text-base);
    font: 600 12px/16px var(--font-sans);
  }
  .panel-note {
    margin: 0;
    color: var(--text-faint);
    font: 400 12px/16px var(--font-sans);
  }
  .variables,
  .tools {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .variables li {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 2px 8px;
    align-items: baseline;
  }
  .var {
    padding: 1px 6px;
    border: 1px solid var(--state-border-info);
    border-radius: 4px;
    background: var(--state-bg-info);
    color: var(--state-fg-info);
    font: 400 12px/16px var(--font-mono);
    cursor: pointer;
  }
  .var-tag {
    justify-self: end;
    color: var(--text-faint);
    font: 400 11px/14px var(--font-sans);
  }
  .var-tag.missing {
    color: var(--state-fg-danger);
    font-weight: 600;
  }
  .var-description {
    grid-column: 1 / -1;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .tools li {
    color: var(--text-base);
    font-size: 12px;
  }
  .foot {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px var(--edge);
    border-top: 1px solid var(--border-muted);
  }
  .foot-line {
    flex: 1;
    min-width: 0;
    color: var(--text-muted);
    font: 400 13px/18px var(--font-sans);
  }
  .foot-line strong {
    color: var(--text-base);
    font-weight: 600;
  }
  .confirm {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
</style>
