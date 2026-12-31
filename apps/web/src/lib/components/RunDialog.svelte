<script lang="ts">
  /**
   * Run this intent (bug-forge C2): a small dialog, in place of the run strip that sat under
   * the goal page (C1's open question 3, decided). The operator reads the question, picks
   * harness › model › thinking with the composer's pill and its picker, and confirms. Once
   * the attempt starts, its state is the attempt card's on the Intents tab (C1), not a strip's.
   *
   * **What runs when nothing is changed** is what always ran: the intent's chain, from worker
   * 1. The pill opens on that worker's pill, so it shows what will run; changing it makes it
   * the run's pick (`App.startRunWith`), which is recorded on the attempt as the operator's.
   *
   * Opened by {@link App.chooseRun} (the row and attempt menus' Run this intent), closed by
   * Cancel, Esc, or the run being accepted; a refusal stays in the dialog with the server's
   * sentence, beside the buttons, as does why it cannot run at all.
   */
  import type { ModelPill } from "@bit/contracts";

  import Button from "./Button.svelte";
  import Modal from "./Modal.svelte";
  import ModelPillPicker from "./ModelPillPicker.svelte";
  import TargetLimitLink from "./TargetLimitLink.svelte";
  import { IconPlay } from "../icons";
  import {
    notRunnableBecause,
    ownWorkers,
    pillWords,
    suggestionText,
  } from "../goalFormat";
  import { modelNameIn } from "../modelNames";
  import { samePill } from "../modelPill";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let intent = $derived(app.runIntent);
  /** What runs with nothing changed: the chain's first worker. */
  let planned = $derived<ModelPill>(
    intent?.chain[0]?.pill ?? { harness: null, model: null, thinking: null },
  );
  /** The operator's pick, while the dialog is open; `undefined` until they change it. */
  let pick = $state<ModelPill | undefined>(undefined);
  let shown = $derived(pick ?? planned);
  /**
   * A change only when it runs something else (fix 1, N3): re-picking worker 1's own
   * values, or naming the defaults its pill leaves unset, is no pick.
   */
  let picked = $derived(
    pick !== undefined && !samePill(pick, planned, app.harnesses, "worker"),
  );
  // A new intent aimed at starts from its own chain.
  $effect(() => {
    void app.runIntentId;
    pick = undefined;
  });

  let blocked = $derived(
    intent === undefined
      ? null
      : notRunnableBecause(intent, app.goalStatusOf(intent)),
  );
  let suggested = $derived(
    intent === undefined
      ? null
      : suggestionText(intent.suggestion, (instanceId, model) =>
          modelNameIn(app.harnesses, { instanceId }, model),
        ),
  );
  /** Nothing on this server can run, said once in the dialog. */
  let noHarness = $derived(
    app.harnesses.length === 0
      ? "This server configures no agent harness, so it will refuse every run."
      : app.harnesses.every((each) => !each.ready)
        ? "No harness on this server is ready to run a worker."
        : "",
  );
  let canRun = $derived(
    intent !== undefined && blocked === null && noHarness === "",
  );
</script>

{#if intent !== undefined}
  <Modal
    title="Run this intent"
    closeDisabled={app.starting}
    onclose={() => app.clearRunChoice()}
    refusal={app.runDetail !== "" ? app.runDetail : (blocked ?? noHarness)}
  >
    {#snippet body()}
      <form
        class="dialog"
        id="run-dialog-form"
        onsubmit={(event) => {
          event.preventDefault();
          if (canRun) void app.startRunWith(shown, picked);
        }}
      >
        <p class="question mono">{intent.question}</p>
        <div class="pill-row">
          <span class="quiet">Runs on</span>
          <ModelPillPicker
            value={shown}
            instances={app.harnesses}
            role="worker"
            label="The run's harness, model and thinking"
            subject="This worker"
            note="This run uses it; nothing is saved. Run starts it at once."
            disabled={app.starting}
            onchange={(next) => (pick = next)}
          />
        </div>
        {#if !picked && intent.chain.length > 1}
          <p class="quiet">
            {#if ownWorkers(intent).length > 1}Then {ownWorkers(intent).length -
                1} more of its workers, one after another{intent.chain.length >
              ownWorkers(intent).length
                ? ", and the goal's fallback worker only if it is needed"
                : ""}.{:else}Then the goal's fallback worker, only if it is
              needed.{/if}
          </p>
        {:else if picked && intent.chain[0] !== undefined}
          <p class="quiet">
            Instead of worker 1's {pillWords(
              intent.chain[0].pill,
              app.harnesses,
            )}.
          </p>
        {/if}
        {#if suggested !== null && !picked}
          <p class="quiet">
            It suggests {suggested}; if that cannot be used, the server's
            default runs and the attempt says so.
          </p>
        {/if}
        {#if app.starting}
          <p class="quiet" role="status">
            Starting the run. This closes when the server answers; it cannot be
            cancelled before then.
          </p>
        {/if}
      </form>
    {/snippet}
    {#snippet refusalMore()}
      <TargetLimitLink {app} onclose={() => app.clearRunChoice()} />
    {/snippet}
    {#snippet footer()}
      <Button
        variant="quiet"
        disabled={app.starting}
        onclick={() => app.clearRunChoice()}
      >
        Cancel
      </Button>
      <Button
        variant="primary"
        type="submit"
        form="run-dialog-form"
        disabled={!canRun}
        loading={app.starting}
      >
        <IconPlay width="10" height="10" aria-hidden="true" />
        Run
      </Button>
    {/snippet}
  </Modal>
{/if}

<style>
  .dialog {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  p {
    margin: 0;
    font-size: 13px;
    line-height: var(--lh-base);
  }
  .question {
    padding: 8px 10px;
    border-radius: var(--radius-md);
    background: var(--bg-deep);
    color: var(--text-base);
    font: 400 12px/18px var(--font-mono);
    overflow-wrap: anywhere;
  }
  .pill-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .quiet {
    color: var(--text-muted);
    font-size: 12px;
  }
</style>
