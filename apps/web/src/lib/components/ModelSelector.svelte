<script lang="ts">
  /**
   * The Harness · Model · Thinking selector: the model pill and the dialog it opens, with the
   * harness rail, the model list and the thinking column (A6 D6). Extracted from the
   * importer's picker (A6 chat generalisation, slice 2) so it mounts outside a chat — A9
   * H4f's Suggest-a-worker dialog, H6's planner chain rows — and the chat's own pickers are
   * built on it.
   *
   * **Controlled.** Every value is the caller's and every pick is a callback: the caller
   * holds what is picked (the importer's in `App`, a dialog's in its own state), so the same
   * control can apply picks as they are made (a new session's model) or stage them under a
   * footer that applies them together (a started session's switch). `open` and `query` are
   * bindable, and owned by the caller so they survive the dialog closing.
   */
  import type {
    HarnessInstanceView,
    HarnessModelView,
    ModelOptionDescriptor,
    ModelOptionSelection,
    PromptRole,
  } from "@bit/contracts";
  import { untrack, type Snippet } from "svelte";

  import { harnessAsk } from "../harnessAsk";
  import { instanceOf, modelDescriptorsIn, modelNameIn } from "../modelNames";

  import HarnessChoice from "./HarnessChoice.svelte";
  import HarnessDialog from "./HarnessDialog.svelte";
  import ModelChip from "./ModelChip.svelte";
  import ModelOptionsColumn from "./ModelOptionsColumn.svelte";
  import { isFullAccess, thinkingSegment } from "../modelPill";

  let {
    instances,
    active,
    role,
    model,
    modelView,
    descriptors,
    selections,
    dropped,
    harness,
    chipModel,
    chipSelections,
    chipThinking,
    chipModelName,
    chipWarning = false,
    chipAccessMark = "inside",
    chipWrap = false,
    open = $bindable(false),
    query = $bindable(""),
    onOpen,
    onPickInstance,
    onPickModel,
    onPickOption,
    chipLabel,
    chipTitle,
    switching = false,
    dialogTitle = "Harness, model and thinking",
    subject = "A session",
    note,
    footer,
    onLeave,
    trigger = $bindable(null),
    lockedReason,
    lockedNote,
  }: {
    /** Every configured instance, ready or not. */
    instances: readonly HarnessInstanceView[];
    /** The instance whose models are listed. */
    active: HarnessInstanceView | undefined;
    /** Whose session it picks for: what decides the full-access mark. */
    role: PromptRole;
    /** The model picked (or staged). */
    model: string;
    modelView: HarnessModelView | undefined;
    descriptors: readonly ModelOptionDescriptor[];
    selections: readonly ModelOptionSelection[];
    dropped: readonly string[];
    /** The harness the chip names: the active instance's, or a pinned session's. */
    harness: string;
    /**
     * The model the chip names, when it is not the one being picked: a started session's,
     * while the dialog stages another. {@link model} when absent.
     */
    chipModel?: string;
    /**
     * What {@link chipModel} is set to: its thinking segment is read from these against
     * {@link chipModel}'s own descriptors. {@link selections} when absent, which are
     * {@link model}'s.
     */
    chipSelections?: readonly ModelOptionSelection[] | undefined;
    /** The pill's thinking segment as words, when the caller has them already. */
    chipThinking?: string | undefined;
    /**
     * The pill's model as words, when the caller has them already: a settings pill on an
     * instance this server no longer configures names its model as stored, not by whatever
     * another instance happens to call the same id.
     */
    chipModelName?: string | undefined;
    /** Marks the pill in warning (H6's same-model rows). */
    chipWarning?: boolean;
    /** Where the chip's full-access mark goes: see `ModelChip`'s `accessMark`. */
    chipAccessMark?: "inside" | "outside";
    /** The chip's parts wrap rather than ellipse: a chat's composer strip (er fix 1, L4). */
    chipWrap?: boolean;
    open?: boolean;
    query?: string;
    /** The chip was pressed. Absent: it toggles {@link open}. */
    onOpen?: () => void;
    onPickInstance: (instanceId: string) => void;
    onPickModel: (modelId: string) => void;
    onPickOption: (descriptorId: string, value: string) => void;
    chipLabel?: string;
    chipTitle?: string;
    /** A switch is with the server: the chip says so quietly. */
    switching?: boolean;
    dialogTitle?: string;
    /** What the options column says the options are of: "A session", "A worker". */
    subject?: string;
    /** A closing line under the model list, in the caller's words. */
    note?: Snippet;
    /** D6's footer, for picks staged and applied together. Absent: picks apply as made. */
    footer?: Snippet;
    /** The selector left the page (its branch changed): the caller closes what it holds. */
    onLeave?: () => void;
    /** The chip, which the dialog hands focus back to when it closes. */
    trigger?: HTMLButtonElement | null;
    /** {@link HarnessChoice}'s: why an instance cannot be picked here, or undefined. */
    lockedReason?: (instance: HarnessInstanceView) => string | undefined;
    /** {@link HarnessChoice}'s: the locked rows' sentence, said once. */
    lockedNote?: string | undefined;
  } = $props();

  /**
   * The chip's instance, model and thinking: the instance by its name, the model by its
   * label (else the provider's name, never an alias; follow-ups A), and the thinking level
   * by its choice's label, read against the chip's own model (goal port, H2/H3).
   */
  let chipInstance = $derived(instanceOf(instances, { harness }) ?? active);
  let chipModelId = $derived(chipModel ?? model);
  let chipModelLabel = $derived(
    chipModelName ??
      (chipModelId === ""
        ? undefined
        : modelNameIn(instances, { harness }, chipModelId)),
  );
  let chipThinkingLabel = $derived(
    chipThinking ??
      (chipModel === undefined
        ? thinkingSegment(descriptors, selections)
        : thinkingSegment(
            modelDescriptorsIn(instances, { harness }, chipModelId),
            chipSelections ?? [],
          )),
  );

  const leaves = () => () => {
    onLeave?.();
  };

  /**
   * The instance shown asked again each time the dialog opens, and when the rail moves to
   * another (fuq, R1-L1): the list it shows is that instance's answer of the last few
   * seconds, not the one read at sign-in, and no other instance's answer holds it. While the
   * answer is on its way the model list says so rather than showing a list about to change.
   * By id: the instance object is replaced when the answer lands, and that is no reason to
   * ask again.
   */
  const ask = harnessAsk();
  let activeId = $derived(active?.instanceId);
  $effect(() => {
    const id = activeId;
    if (open) untrack(() => void ask?.ask(id));
  });
  let asking = $derived(open && (ask?.asking(activeId) ?? false));
</script>

<div class="picker" {@attach leaves}>
  <ModelChip
    {harness}
    model={chipModelId}
    modelLabel={chipModelLabel}
    thinking={chipThinkingLabel}
    fullAccess={isFullAccess(chipInstance, role)}
    accessMark={chipAccessMark}
    wrap={chipWrap}
    warning={chipWarning}
    expanded={open}
    {switching}
    label={chipLabel}
    title={chipTitle}
    bind:trigger
    onclick={() => {
      if (onOpen === undefined) open = !open;
      else onOpen();
    }}
  />

  {#if open}
    <HarnessDialog
      opener={trigger}
      title={dialogTitle}
      onclose={() => (open = false)}
      {...footer === undefined ? {} : { footer }}
    >
      <HarnessChoice
        {instances}
        {active}
        {role}
        {model}
        {asking}
        bind:query
        {onPickInstance}
        {onPickModel}
        {...note === undefined ? {} : { note }}
        {...lockedReason === undefined ? {} : { lockedReason }}
        {...lockedNote === undefined ? {} : { lockedNote }}
      >
        {#snippet options()}
          <ModelOptionsColumn
            instance={active}
            {model}
            {modelView}
            {descriptors}
            {selections}
            {dropped}
            onPick={onPickOption}
            {subject}
            {asking}
          />
        {/snippet}
      </HarnessChoice>
    </HarnessDialog>
  {/if}
</div>

<style>
  /*
   * The chip's own wrapper, which once anchored a popover and now only keeps the chip one
   * flex item on the strip, exactly as the chip alone was. The dialog is not in it:
   * `HarnessDialog` leaves only an empty, `hidden` origin here and renders at the end of
   * `<body>`, out of the composer's form.
   */
  .picker {
    display: flex;
    /* Gives way before the send button does, as every control on this strip does. */
    min-width: 0;
  }
</style>
