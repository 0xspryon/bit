<script lang="ts">
  /**
   * The Intents tab's four dialogs (goal-loop slice 5a): Reject… (H4c, a reason is
   * required), Suggest a worker… (H4f, the worker definition and harness › model › thinking
   * for the end of the chain, with an optional why), Stop worker… (H4g, an optional reason)
   * and Resume in another worker… (H4g, which chain worker runs the new attempt, and as which
   * worker definition — slice 5b).
   *
   * One at a time, from {@link App.intentDialog}. Nothing is sent until the dialog's own
   * button is pressed; a refusal stays in the dialog with the server's sentence.
   */
  import Button from "./Button.svelte";
  import Modal from "./Modal.svelte";
  import ModelPillPicker from "./ModelPillPicker.svelte";
  import WorkerDefinitionPicker from "./WorkerDefinitionPicker.svelte";
  import {
    pillWords,
    ranAsPlanned,
    sideQuestMark,
    stopParkedWords,
    workerFromText,
  } from "../goalFormat";
  import { defaultInstance } from "../modelPill";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let dialog = $derived(app.intentDialog);
  let intent = $derived(
    dialog === null
      ? undefined
      : app.intents.find((entry) => entry.intentId === dialog.intentId),
  );
  let attempt = $derived(
    dialog === null || !("attemptId" in dialog)
      ? undefined
      : intent?.attemptList.find(
          (entry) => entry.attemptId === dialog.attemptId,
        ),
  );
  /** A chain worker's definition, as the dialogs name it: bit's `worker` goes unnamed. */
  const definitionOf = (id: string): string | undefined =>
    id === "worker" ? undefined : id;
  /** What Resume's chosen chain worker runs as: the operator's pick, or its own. */
  let resumeDefinition = $derived(
    app.intentDialogDefinition !== ""
      ? app.intentDialogDefinition
      : (intent?.chain.at(app.intentDialogWorker)?.definitionId ?? "worker"),
  );
  /**
   * Whether this Resume reopens the attempt's own harness session (bug-forge C4), as the
   * server decides it: the attempt was cut off without a verdict (Paused, or a server stop or
   * crash), no later attempt reopened it, and the same chain worker runs it as the same
   * definition on the instance it ran on ({@link runsOn}). The server still falls back to fresh when the
   * harness no longer holds the session.
   */
  let reopens = $derived.by(() => {
    if (dialog?.kind !== "resume" || attempt === undefined) return false;
    const worker = intent?.chain.at(app.intentDialogWorker);
    return (
      (attempt.status === "interrupted" || attempt.status === "uncertain") &&
      attempt.stop === null &&
      attempt.startRefusal === null &&
      (attempt.end?.verdict ?? null) === null &&
      (attempt.resumedAs ?? null) === null &&
      attempt.chainIndex === app.intentDialogWorker &&
      resumeDefinition === attempt.definitionId &&
      worker !== undefined &&
      intent !== undefined &&
      attempt.pill.harness !== null &&
      runsOn(
        heldPickOf(attempt.attemptId) ?? worker.pill.harness,
        intent.suggestion.instanceId,
      ) === attempt.pill.harness
    );
  });
  /**
   * The instance of the pick the pause held for this attempt, when the same chain worker
   * resumes it (bug-forge E, C4 review 2 N3): the server runs that resume on the operator's
   * pick again, not on the worker's pill. `undefined` when no pick is held for it, or the
   * pick left the instance to the pill.
   */
  const heldPickOf = (attemptId: string): string | undefined => {
    const held = intent?.pauseHeld;
    return held !== undefined &&
      held.resumeFrom === attemptId &&
      held.workerIndex === app.intentDialogWorker
      ? (held.pickInstanceId ?? undefined)
      : undefined;
  };
  /**
   * The instance a chain worker's start resolves to, as the server resolves it (bug-forge C4
   * fix 1, N2): its pill's own instance; for a pill on the default, the intent's suggested
   * instance when this server configures it **and it is ready** (bug-forge E, N3), else the
   * default — the first configured one.
   * The server compares that resolved instance with the one the attempt ran on, so a pill on
   * the default is a match only while the default is still that instance.
   */
  const runsOn = (
    pill: string | null,
    suggested: string | null,
  ): string | undefined =>
    pill ??
    (suggested !== null &&
    app.harnesses.some(
      (instance) => instance.instanceId === suggested && instance.ready,
    )
      ? suggested
      : defaultInstance(app.harnesses)?.instanceId);
  /** A proposal is declined, not rejected (findings loop F8b). */
  let declining = $derived(intent?.status === "proposed");
  let sideQuest = $derived(
    intent === undefined ? undefined : sideQuestMark(intent),
  );
  let title = $derived(
    dialog === null
      ? ""
      : dialog.kind === "reject"
        ? declining
          ? "Decline this proposal?"
          : "Reject this intent?"
        : dialog.kind === "suggest"
          ? "Suggest a worker"
          : dialog.kind === "stop"
            ? `Stop ${attempt?.chainIndex == null ? "this worker" : `Worker ${String(attempt.chainIndex + 1)}`}?`
            : "Resume in another worker",
  );
  let action = $derived(
    dialog === null
      ? ""
      : dialog.kind === "reject"
        ? declining
          ? "Decline"
          : "Reject intent"
        : dialog.kind === "suggest"
          ? "Suggest worker"
          : dialog.kind === "stop"
            ? "Stop worker"
            : "Resume",
  );
</script>

{#if dialog !== null && intent !== undefined}
  <Modal {title} onclose={() => app.closeIntentDialog()}>
    {#snippet body()}
      <form
        class="dialog"
        id="intent-dialog-form"
        onsubmit={(event) => {
          event.preventDefault();
          void app.submitIntentDialog();
        }}
      >
        <p class="question mono">{intent.question}</p>

        {#if dialog.kind === "reject"}
          {#if sideQuest !== undefined}
            <!-- A side-quest (findings loop F8b): what the main agent said of it. -->
            <p class="side-quest-why" data-side-quest-why>
              <span class="caps">Side-quest</span> — the planner proposed it as
              outside this goal's objective: {sideQuest.why}
            </p>
          {/if}
          <label for="intent-dialog-text">Reason</label>
          <p class="quiet" id="intent-dialog-reason-help">
            {#if declining && sideQuest !== undefined}
              It closes only this proposal, and the planner reads your reason:
              it will not propose it again. To exclude a whole area, add a scope
              entry.
            {:else if declining}
              <!-- Only a side-quest's decline is held against every door (F8b fix 1, RV-L2). -->
              It closes only this proposal, and the planner reads your reason. To
              exclude a whole area, add a scope entry.
            {:else}
              It closes only this intent; to exclude a whole area, add a scope
              entry.
            {/if}
          </p>
          <textarea
            id="intent-dialog-text"
            rows="3"
            required
            aria-describedby="intent-dialog-reason-help"
            placeholder="What exactly must not be tested, and why"
            bind:value={app.intentDialogText}
            disabled={app.intentDialogBusy}></textarea>
        {:else if dialog.kind === "suggest"}
          <h4 class="caps">Workers now</h4>
          <ol class="workers">
            {#each intent.chain as worker, index (index)}
              <li>
                <span class="number">{index + 1}</span>
                {#if definitionOf(worker.definitionId) !== undefined}
                  <span class="mono definition-id">{worker.definitionId}</span>
                {/if}
                <span class="mono">{pillWords(worker.pill, app.harnesses)}</span
                >
                <span class="quiet">{workerFromText(worker)}</span>
              </li>
            {/each}
          </ol>
          <h4>Add a worker</h4>
          <div class="pill-row">
            <span class="quiet">Worker</span>
            <WorkerDefinitionPicker
              value={app.intentDialogDefinition}
              definitions={app.intentDialogDefinitions}
              label="The suggested worker's definition"
              disabled={app.intentDialogBusy}
              ondefinition={(action) => {
                // A9 H4f: Open Agents settings…, pinned under the list.
                app.closeIntentDialog();
                app.definitionAction(action);
              }}
              onchange={(next) => (app.intentDialogDefinition = next)}
            />
            <ModelPillPicker
              value={app.intentDialogPill}
              instances={app.harnesses}
              role="worker"
              label="The suggested worker: harness, model and thinking"
              subject="This worker"
              disabled={app.intentDialogBusy}
              onchange={(next) => (app.intentDialogPill = next)}
            />
          </div>
          <label for="intent-dialog-text"
            >Why <span class="quiet">Optional</span></label
          >
          <textarea
            id="intent-dialog-text"
            rows="2"
            placeholder="A third model, so two models' blind spots don't decide it"
            bind:value={app.intentDialogText}
            disabled={app.intentDialogBusy}></textarea>
        {:else if dialog.kind === "stop"}
          {#if attempt?.parked !== undefined}
            <!-- Stop on a parked worker (findings loop F6c §8): nothing of it runs, so
                 stopping only gives up its hold on the intent. The report goes on. -->
            <p data-stop-parked>
              This worker is parked: its session is already ended, and stopping
              it releases the intent, which goes back to Open. {stopParkedWords(
                attempt.parked,
              )}
            </p>
          {:else}
            <p>
              The attempt ends where it is; its transcript stays. The intent
              goes back to Open, and you can resume it in another worker.
            </p>
          {/if}
          <label for="intent-dialog-text"
            >Reason <span class="quiet">Optional</span></label
          >
          <textarea
            id="intent-dialog-text"
            rows="2"
            placeholder="Shown on the attempt"
            bind:value={app.intentDialogText}
            disabled={app.intentDialogBusy}></textarea>
        {:else if reopens}
          <!-- bug-forge C4: the same worker, as the same definition, on the instance it ran
               on, reopens the paused attempt's own session. -->
          <p class="reopens">
            Worker {app.intentDialogWorker + 1} reopens attempt {attempt?.number ??
              "?"}'s session as a new attempt: it keeps its whole conversation.
            If the harness no longer holds the session, it starts fresh from the
            handoff summary.
          </p>
        {:else}
          <p>
            A new attempt continues from attempt {attempt?.number ?? "?"}: it
            gets the Next-worker handoff brief and can read the earlier
            attempts.
          </p>
        {/if}
        {#if dialog.kind === "resume"}
          <fieldset class="choices">
            <legend>Which worker runs it</legend>
            {#each intent.chain as worker, index (index)}
              <label class="choice">
                <input
                  type="radio"
                  name="resume-worker"
                  value={index}
                  checked={app.intentDialogWorker === index}
                  onchange={() => {
                    app.intentDialogWorker = index;
                    // Another chain worker runs as its own definition until one is picked.
                    app.intentDialogDefinition = "";
                  }}
                  disabled={app.intentDialogBusy}
                />
                <span>
                  Worker {index + 1} ·
                  {#if definitionOf(worker.definitionId) !== undefined}
                    <span class="mono definition-id">{worker.definitionId}</span
                    >
                  {/if}
                  <span class="mono"
                    >{pillWords(worker.pill, app.harnesses)}</span
                  >
                  <span class="quiet">{workerFromText(worker)}</span>
                  {#if index === attempt?.chainIndex && attempt !== undefined && ranAsPlanned(worker.pill, attempt.pill)}
                    <!-- The pill that ran the attempt: choosing it runs that again (fix 2
                         nit). When the Run override ran something else, this worker is
                         not "again". -->
                    <span class="again">again</span>
                  {/if}
                </span>
              </label>
            {/each}
          </fieldset>
          <div class="pill-row">
            <span class="quiet">Runs as</span>
            <WorkerDefinitionPicker
              value={resumeDefinition}
              definitions={app.intentDialogDefinitions}
              label="The worker definition the new attempt runs as"
              disabled={app.intentDialogBusy}
              ondefinition={(action) => {
                app.closeIntentDialog();
                app.definitionAction(action);
              }}
              onchange={(next) => (app.intentDialogDefinition = next)}
            />
          </div>
        {/if}

        {#if app.intentDialogDetail !== ""}
          <p class="error" role="alert">{app.intentDialogDetail}</p>
        {/if}
      </form>
    {/snippet}
    {#snippet footer()}
      <Button
        variant="quiet"
        disabled={app.intentDialogBusy}
        onclick={() => app.closeIntentDialog()}
      >
        Cancel
      </Button>
      <Button
        variant={dialog.kind === "reject" || dialog.kind === "stop"
          ? "danger"
          : "primary"}
        type="submit"
        form="intent-dialog-form"
        loading={app.intentDialogBusy}
      >
        {action}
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
  h4 {
    margin: 4px 0 0;
    font: 600 12px/var(--lh-compact) var(--font-sans);
  }
  .question {
    padding: 8px 10px;
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
  }
  .mono {
    font-family: var(--font-mono);
    font-size: 11px;
    overflow-wrap: anywhere;
  }
  .quiet {
    color: var(--text-muted);
    font-size: 12px;
  }
  .side-quest-why {
    font-size: 12px;
    color: var(--text-muted);
  }
  label {
    font: 530 13px/var(--lh-compact) var(--font-sans);
  }
  textarea {
    width: 100%;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 15px/22px var(--font-sans);
    resize: vertical;
  }
  .workers {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: 12px;
  }
  .workers li {
    display: flex;
    gap: 12px;
    align-items: baseline;
    padding: 7px 0;
    border-top: 1px solid var(--border-muted);
  }
  /* A9 H4f's "WORKERS NOW": the details' own heading style. */
  h4.caps {
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .number {
    color: var(--text-faint);
  }
  .pill-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }
  .definition-id {
    padding: 0 5px;
    border-radius: var(--radius-sm);
    background: var(--bg-layer-01);
  }
  .choices {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
    border: 0;
  }
  legend {
    padding: 0 0 4px;
    font: 530 13px/var(--lh-compact) var(--font-sans);
  }
  .choice {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    font-weight: 400;
    font-size: 13px;
  }
  .again {
    margin-left: 4px;
    padding: 0 6px;
    border-radius: var(--radius-sm);
    background: var(--bg-layer-01);
    color: var(--text-muted);
    font-size: 11px;
  }
  .error {
    color: var(--state-fg-danger);
    font-size: 12px;
    overflow-wrap: anywhere;
  }
</style>
