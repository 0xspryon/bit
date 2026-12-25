<script lang="ts">
  /**
   * The goal chat's model pill, in the composer's strip (A9 H2/H2c; bug-forge C2 fix 1): the
   * same harness › model › thinking pill and Harness · Model · Thinking dialog as the
   * importer's chat and the Run dialog ({@link ModelSelector}), on the server's
   * `switchGoalModel` route.
   *
   * **It reads back what the session runs**: the open goal-agent session's recorded
   * instance, model and options (`GoalSessionView`), which a switch's answer replaces. A
   * switch applies from the session's next message — a live session from its next model
   * call, a dormant one when the next message reopens it — and the line under the box says
   * which (`App.switchGoalModel`).
   *
   * **The harness is the session's for good.** Picks are staged in the dialog and applied
   * together by "Use for this session", one call, as the importer's started session does. A
   * goal session cannot be opened on a harness from here (a new one opens on the goal's
   * goal-agent pill in Settings), so another harness in the rail is said and not offered.
   *
   * **A session nothing has been said in yet** is the one moment its harness can be chosen
   * (round uata, UAT item 10): the pill opens the same dialog with every harness offered,
   * and "Use for this session" stages the pick in `App.goalSessionPick` — no call — for the
   * first message to open the session on. Until something is staged the pill shows the
   * goal's goal-agent pill in Settings, which staging never changes. An ended session's
   * pill and an ended goal's are held: the server would refuse their switch.
   */
  import {
    defaultModelPill,
    droppedModelOptionIds,
    explicitModelOptionSelections,
    goalIsOpen,
    modelOptionDescriptors,
    catalogueEntryOf,
    type ModelOptionSelection,
  } from "@bit/contracts";

  import { withModelOptionPicked, type App } from "../app.svelte";
  import { modelNameIn } from "../modelNames";
  import {
    isFullAccess,
    resolvePill,
    thinkingDescriptor,
    thinkingSegment,
  } from "../modelPill";
  import ErrorDialog from "./ErrorDialog.svelte";
  import ModelChip from "./ModelChip.svelte";
  import ModelSelector from "./ModelSelector.svelte";

  let {
    app,
    open = $bindable(false),
  }: {
    app: App;
    /** Whether the dialog is open, for the chat: nothing opens a session under a pick. */
    open?: boolean;
  } = $props();

  /** The open session's row, unless the chat is a new session nothing has been said in. */
  let view = $derived(app.goalNewSession ? undefined : app.goalChatSessionView);
  let instance = $derived(
    view?.harnessInstanceId == null
      ? undefined
      : app.harnesses.find(
          (each) => each.instanceId === view.harnessInstanceId,
        ),
  );
  /** The session's model as recorded, when it has one to switch from. */
  let model = $derived(
    view?.harnessInstanceId == null ? undefined : (view.model ?? undefined),
  );
  let goalOpen = $derived(
    app.openGoalView === undefined || goalIsOpen(app.openGoalView.status),
  );
  let switchable = $derived(
    model !== undefined &&
      instance !== undefined &&
      view?.state !== "ended" &&
      goalOpen,
  );

  /** What a first message opens on: the goal's goal-agent pill, as Settings holds it. */
  let goalPill = $derived(
    (app.goalSettings.goalId === app.openGoalId
      ? app.goalSettings.goal?.settings.goalAgent
      : undefined) ?? defaultModelPill(),
  );
  let opensOn = $derived(resolvePill(goalPill, app.harnesses, "goal"));

  /**
   * A session nothing has been said in, on a goal that still takes messages: its pill
   * stages what the first message opens it on (round uata, UAT item 10). Held while bit
   * opens it on a planner question (round chatquestion): that is on the goal's own pill.
   */
  let fresh = $derived(
    app.goalChatFresh && goalOpen && !switchable && !app.goalChatIsOpening,
  );
  /** What is staged for it, and the instance that names. */
  let pick = $derived(app.goalSessionPickStaged);
  let pickedInstance = $derived(
    pick === undefined
      ? undefined
      : app.harnesses.find((each) => each.instanceId === pick.instanceId),
  );
  /**
   * The pick the session on screen was just opened on, until its own row says so: without
   * it the pill would fall back to the Settings default for the moment in between.
   */
  let openedOn = $derived(
    view === undefined &&
      app.goalSessionPick?.openedSession !== undefined &&
      app.goalSessionPick.openedSession === app.goalChatSession
      ? app.goalSessionPick
      : undefined,
  );
  let openedOnInstance = $derived(
    openedOn === undefined
      ? undefined
      : app.harnesses.find((each) => each.instanceId === openedOn.instanceId),
  );

  /** The session's thinking level, read against its own model's descriptors. */
  let sessionThinking = $derived(
    model === undefined
      ? undefined
      : thinkingSegment(
          modelOptionDescriptors(catalogueEntryOf(instance?.models, model)),
          view?.modelOptions ?? [],
        ),
  );

  /* ── The dialog: staged, then applied together ─────────────────────────────── */

  let query = $state("");
  let trigger = $state<HTMLButtonElement | null>(null);
  let confirmButton = $state<HTMLButtonElement | null>(null);
  const noteId = $props.id();
  let stagedInstanceId = $state("");
  let stagedModel = $state("");
  let stagedOptions = $state<Record<string, readonly ModelOptionSelection[]>>(
    {},
  );
  /** Which opening is on screen: an answer closes the dialog only if it is still its own. */
  let opening = 0;

  // Closed whenever the session on screen changes: a dialog left open would stage the last
  // session's pick under the next one's pill.
  $effect(() => {
    void app.goalChatSession;
    open = false;
  });

  let stagedInstance = $derived(
    app.harnesses.find((each) => each.instanceId === stagedInstanceId),
  );
  let stagedModelView = $derived(
    stagedInstance?.models.find((entry) => entry.id === stagedModel),
  );
  let stagedDescriptors = $derived(modelOptionDescriptors(stagedModelView));
  let stagedKey = $derived(`${stagedInstanceId}\u0000${stagedModel}`);
  let stagedSelections = $derived(stagedOptions[stagedKey] ?? []);
  let stagedDropped = $derived(
    droppedModelOptionIds(stagedDescriptors, stagedSelections),
  );
  let otherHarness = $derived(
    !fresh &&
      instance !== undefined &&
      stagedInstanceId !== instance.instanceId,
  );
  let switching = $derived(
    app.goalModelSwitching !== undefined &&
      app.goalModelSwitching === app.goalChatSession,
  );
  let failure = $derived(
    app.goalModelFailure !== undefined &&
      app.goalModelFailure.session === app.goalChatSession
      ? app.goalModelFailure.notice
      : undefined,
  );

  function openDialog(): void {
    if (instance === undefined || model === undefined) return;
    stagedInstanceId = instance.instanceId;
    // By the catalogue's own entry: a session reports its model in the provider's spelling.
    stagedModel = catalogueEntryOf(instance.models, model)?.id ?? model;
    stagedOptions = {
      [`${instance.instanceId}\u0000${stagedModel}`]: view?.modelOptions ?? [],
    };
    query = "";
    opening += 1;
    open = true;
  }

  /**
   * A fresh session's dialog opens on what is staged, else on what the first message would
   * open on anyway: the goal's goal-agent pill, read as Settings reads it.
   */
  function openFreshDialog(): void {
    const from = freshStart();
    stagedInstanceId = from.instanceId;
    stagedModel = from.model;
    stagedOptions = {
      [`${from.instanceId}\u0000${from.model}`]: from.modelOptions,
    };
    query = "";
    opening += 1;
    open = true;
  }

  function freshStart(): {
    readonly instanceId: string;
    readonly model: string;
    readonly modelOptions: readonly ModelOptionSelection[];
  } {
    if (pick !== undefined) return pick;
    const descriptor = thinkingDescriptor(opensOn.descriptors);
    return {
      instanceId:
        opensOn.instance?.instanceId ?? app.harnesses[0]?.instanceId ?? "",
      model: opensOn.instance === undefined ? "" : opensOn.model,
      // Only a level Settings names: the model's own default is staged as no pick at all.
      modelOptions:
        descriptor === undefined || goalPill.thinking === null
          ? []
          : [{ id: descriptor.id, value: goalPill.thinking }],
    };
  }

  function pickInstance(instanceId: string): void {
    stagedInstanceId = instanceId;
    const started = fresh ? freshStart() : undefined;
    stagedModel =
      started !== undefined
        ? started.instanceId === instanceId && started.model !== ""
          ? started.model
          : (app.harnesses.find((each) => each.instanceId === instanceId)
              ?.defaultModel ?? "")
        : instanceId === instance?.instanceId && model !== undefined
          ? (catalogueEntryOf(instance.models, model)?.id ?? model)
          : (app.harnesses.find((each) => each.instanceId === instanceId)
              ?.defaultModel ?? "");
    query = "";
  }

  /**
   * A fresh session's "Use for this session": staged in the app, no call. The first message
   * carries it, and the server checks it then as it checks a switch.
   */
  function stage(): void {
    if (stagedModel === "" || stagedInstanceId === "") return;
    app.stageGoalSessionPick({
      instanceId: stagedInstanceId,
      model: stagedModel,
      modelOptions:
        explicitModelOptionSelections(stagedDescriptors, stagedSelections) ??
        [],
    });
    open = false;
  }

  function pickOption(descriptorId: string, value: string): void {
    const next = withModelOptionPicked(
      stagedOptions,
      stagedKey,
      stagedDescriptors,
      descriptorId,
      value,
    );
    if (next !== undefined) stagedOptions = next;
  }

  /**
   * Another harness in the rail, drawn and not offered (bug-forge C2 fix 2, N2): the session
   * is on its harness for good, so picking one only led to a footer saying so.
   */
  function lockedReason(each: {
    readonly instanceId: string;
    readonly displayName: string;
  }): string | undefined {
    if (instance === undefined || each.instanceId === instance.instanceId)
      return undefined;
    return `A goal session stays on ${instance.displayName}: a session on ${each.displayName} opens from the goal's goal-agent pill in Settings.`;
  }

  /** "Use for this session": one switch with the model and its options together. */
  async function confirm(): Promise<void> {
    if (stagedModel === "" || switching || otherHarness) return;
    const sent = opening;
    const options = explicitModelOptionSelections(
      stagedDescriptors,
      stagedSelections,
    );
    if (await app.switchGoalModel(stagedModel, options)) {
      if (sent === opening) open = false;
    }
  }
</script>

{#snippet sessionFooter()}
  <p class="foot-note" id={noteId}>
    {#if otherHarness}
      This session stays on {instance?.displayName}. A goal session cannot move
      to {stagedInstance?.displayName ?? stagedInstanceId}: a new session opens
      on the goal's goal-agent pill in Settings.
    {:else}
      This session stays on {instance?.displayName}. Its model and thinking
      level change from its next message.
    {/if}
  </p>
  <button class="foot-button" type="button" onclick={() => (open = false)}
    >Cancel</button
  >
  <button
    class="foot-button primary"
    type="button"
    bind:this={confirmButton}
    aria-describedby={noteId}
    aria-disabled={stagedModel === "" || switching || otherHarness}
    onclick={() => void confirm()}
  >
    {switching ? "Switching…" : "Use for this session"}
  </button>
{/snippet}

{#snippet freshFooter()}
  <p class="foot-note" id={noteId}>
    This session has not started: its first message opens it on what you pick
    here. The goal's default in Settings does not change, and once the session
    has started its harness is fixed.
  </p>
  <button class="foot-button" type="button" onclick={() => (open = false)}
    >Cancel</button
  >
  <button
    class="foot-button primary"
    type="button"
    bind:this={confirmButton}
    aria-describedby={noteId}
    aria-disabled={stagedModel === "" || stagedInstanceId === ""}
    onclick={stage}
  >
    Use for this session
  </button>
{/snippet}

{#if fresh}
  <ModelSelector
    chipWrap
    instances={app.harnesses}
    active={stagedInstance}
    role="goal"
    model={stagedModel}
    modelView={stagedModelView}
    descriptors={stagedDescriptors}
    selections={stagedSelections}
    dropped={stagedDropped}
    harness={pick === undefined
      ? opensOn.harness
      : (pickedInstance?.displayName ?? pick.instanceId)}
    chipModel={pick === undefined ? opensOn.model : pick.model}
    chipSelections={pick?.modelOptions}
    chipModelName={pick === undefined ? opensOn.modelName : undefined}
    chipThinking={pick === undefined ? opensOn.thinkingLabel : undefined}
    bind:open
    bind:query
    bind:trigger
    onOpen={openFreshDialog}
    onPickInstance={pickInstance}
    onPickModel={(modelId) => (stagedModel = modelId)}
    onPickOption={pickOption}
    subject="This session"
    chipLabel="This session's harness, model and thinking"
    chipTitle={pick === undefined
      ? "What this session's first message opens it on: the goal's goal-agent pill in Settings. Pick another harness, model or thinking level for this session here, before its first message."
      : "What this session's first message opens it on: your pick for this session. The goal's goal-agent pill in Settings is unchanged."}
    footer={freshFooter}
  />
{:else if switchable && instance !== undefined && model !== undefined && view !== undefined}
  <ModelSelector
    chipWrap
    instances={app.harnesses}
    active={stagedInstance}
    role="goal"
    model={stagedModel}
    modelView={stagedModelView}
    descriptors={stagedDescriptors}
    selections={stagedSelections}
    dropped={stagedDropped}
    harness={instance.displayName}
    chipModel={model}
    chipSelections={view.modelOptions ?? []}
    bind:open
    bind:query
    bind:trigger
    onOpen={openDialog}
    onPickInstance={pickInstance}
    onPickModel={(modelId) => (stagedModel = modelId)}
    onPickOption={pickOption}
    {switching}
    subject="This session"
    chipLabel="This session's harness, model and thinking"
    chipTitle="The harness, model and thinking level this goal-agent session runs on. A switch applies from its next message; the harness is fixed."
    footer={sessionFooter}
    {lockedReason}
    lockedNote={instance === undefined
      ? undefined
      : `A goal session stays on ${instance.displayName}: a session on another harness opens from the goal's goal-agent pill in Settings.`}
  />
{:else if model !== undefined}
  <ModelChip
    kind="held"
    wrap
    harness={instance?.displayName ?? view?.harnessInstanceId ?? ""}
    {model}
    modelLabel={modelNameIn(
      app.harnesses,
      { instanceId: view?.harnessInstanceId },
      model,
    )}
    thinking={sessionThinking}
    fullAccess={isFullAccess(instance, "goal")}
    title="The model this session ran on. It cannot be switched now."
  />
{:else if openedOn !== undefined}
  <ModelChip
    kind="held"
    wrap
    harness={openedOnInstance?.displayName ?? openedOn.instanceId}
    model={openedOn.model}
    modelLabel={modelNameIn(
      app.harnesses,
      { instanceId: openedOn.instanceId },
      openedOn.model,
    )}
    thinking={thinkingSegment(
      modelOptionDescriptors(
        catalogueEntryOf(openedOnInstance?.models, openedOn.model),
      ),
      openedOn.modelOptions,
    )}
    fullAccess={isFullAccess(openedOnInstance, "goal")}
    title="What this session opened on: your pick for it. Its model and thinking level can be switched here once it has started."
  />
{:else}
  <ModelChip
    kind="held"
    wrap
    harness={opensOn.harness}
    model={opensOn.model}
    modelLabel={opensOn.modelName}
    thinking={opensOn.thinkingLabel}
    fullAccess={opensOn.fullAccess}
    title="What this session's first message opens it on: the goal's goal-agent pill in Settings. Once it has started, its model and thinking level can be switched here."
  />
{/if}

{#if failure !== undefined}
  <ErrorDialog
    {...failure}
    opener={open ? confirmButton : trigger}
    ondismiss={() => app.dismissGoalModelFailure()}
  />
{/if}

<style>
  /* D6's footer, as the importer's started session draws it. */
  .foot-note {
    flex: 1;
    min-width: 0;
    margin: 0;
    color: var(--text-muted);
    font: 400 11px/16px var(--font-sans);
    text-wrap: pretty;
  }
  .foot-button {
    flex: none;
    height: 30px;
    padding: 0 13px;
    box-sizing: border-box;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    background: transparent;
    color: var(--text-base);
    font: 500 12px/28px var(--font-sans);
    cursor: pointer;
  }
  .foot-button:hover {
    background: var(--overlay-hover);
  }
  /* D6's "Use for this session": the inverse fill, darkened by an inset overlay on hover. */
  .foot-button.primary {
    padding: 0 15px;
    border-color: transparent;
    background: var(--bg-inverse);
    color: var(--text-inverse);
  }
  .foot-button.primary:hover {
    background: var(--bg-inverse);
    box-shadow: inset 0 0 0 999px
      color-mix(in srgb, var(--text-inverse) 12%, transparent);
  }
  .foot-button.primary[aria-disabled="true"] {
    cursor: default;
    opacity: 0.7;
  }
  .foot-button:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
</style>
