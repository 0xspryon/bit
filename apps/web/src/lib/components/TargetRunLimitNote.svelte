<script lang="ts">
  /**
   * Under a goal's "Run at most": the target's own limit, which holds beside it (goal port W1).
   * When the goal's number is the higher one it does nothing, so this says that and offers to
   * raise the target's (round runlimit): the operator raised a goal's limit to 2, and every
   * second Run was still refused.
   */
  import { MAX_CONCURRENT } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import Button from "./Button.svelte";
  import PlaceLink from "./PlaceLink.svelte";

  let {
    app,
    targetMax,
    goalMax,
    editable,
  }: {
    app: App;
    /** The target's "Run at most (whole target)", as last read. */
    targetMax: number;
    /** The goal's number as the field shows it, saved or not. */
    goalMax: number;
    editable: boolean;
  } = $props();

  let settingsState = $derived(app.goalSettings);
  let heldBack = $derived(goalMax > targetMax);
  let raisable = $derived(
    editable && Number.isInteger(goalMax) && goalMax <= MAX_CONCURRENT,
  );
  /** Pressed here: a refusal left by Target settings is not this note's to repeat. */
  let asked = $state(false);

  async function raise(): Promise<void> {
    asked = true;
    // The button goes with what it fixed; focus stays at the field it stood under.
    if (await settingsState.saveRunLimit(goalMax))
      document.getElementById("settings-max-concurrent")?.focus();
  }
</script>

<div class={["target-max", heldBack && "held-back"]}>
  {#if heldBack}
    <p>
      The target's limit holds this back: at most {targetMax} at once across all this
      target's goals, whatever is set here. It is Run at most (whole target), in {@render where()}.
    </p>
    {#if raisable}
      <Button
        size="sm"
        variant="outline"
        loading={settingsState.runLimitSaving}
        onclick={() => void raise()}
      >
        Raise the target's limit to {goalMax}
      </Button>
    {/if}
  {:else}
    <p>
      And at most {targetMax} at once across all this target's goals: Run at most
      (whole target), in {@render where()}.
    </p>
  {/if}
  {#if asked && settingsState.runLimitRefused}
    <p class="refused" role="alert">{settingsState.runLimitLine}</p>
  {/if}
</div>

{#snippet where()}<PlaceLink
    {app}
    place={{
      kind: "targetSettings",
      targetId: app.viewTargetId,
      page: "goal-defaults",
    }}>Target settings › Goal defaults</PlaceLink
  >{/snippet}

<style>
  /* A line of its own under the field. */
  .target-max {
    display: flex;
    flex-basis: 100%;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
  }
  p {
    margin: 0;
    color: var(--text-faint);
    font: 400 11px/15px var(--font-sans);
  }
  .held-back p {
    color: var(--state-fg-warning);
    font: 400 12px/17px var(--font-sans);
  }
  .target-max .refused {
    color: var(--state-fg-danger);
    font: 400 12px/17px var(--font-sans);
  }
</style>
