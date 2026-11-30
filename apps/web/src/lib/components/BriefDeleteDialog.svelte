<script lang="ts">
  /**
   * Delete a brief: back to bit's text (A10 B7, bug-forge E).
   *
   * Opened from a file-missing row's Delete…, its ··· menu, or the brief's header. **Delete is
   * offered only once the brief's file is missing**: bit drops its stored copy, the moment
   * goes back to bit's own text, and nothing on disk changes — bit never deletes a file.
   * Unlike deleting an agent, nothing else changes: no setting names a brief. Other targets
   * reading the same folder are named when there are any: they show the brief as file
   * missing too, and each deletes its own copy.
   */
  import { AGENT_DELETE_DISABLED_HINT } from "@bit/contracts";
  import { builtInBrief } from "@bit/prompts";

  import Button from "./Button.svelte";
  import Modal from "./Modal.svelte";
  import { IconTrash, IconWarning } from "../icons";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let folderState = $derived(app.briefFolder);
  let plan = $derived(folderState.plan);
  let open = $derived(plan !== undefined || folderState.planDetail !== "");
  let name = $derived(
    plan === undefined ? "" : (builtInBrief(plan.moment)?.name ?? plan.moment),
  );
  let label = $derived(
    plan === undefined
      ? undefined
      : folderState.view?.briefs.find((row) => row.moment === plan.moment)
          ?.label,
  );

  const close = () => folderState.closeDelete();
  const confirm = () => void folderState.confirmDelete();
</script>

{#if open}
  <Modal
    title={plan === undefined
      ? "Delete"
      : !plan.deletable
        ? `${plan.file ?? plan.moment} is not deleted`
        : `Delete ${plan.file ?? plan.moment}?`}
    onclose={close}
    width={600}
    maxHeight={640}
  >
    {#snippet heading()}
      <h2 class="title">
        {#if plan === undefined}Delete{:else if !plan.deletable}<span
            class="mono">{plan.file ?? plan.moment}</span
          > is not deleted{:else}Delete <span class="mono"
            >{plan.file ?? plan.moment}</span
          >?{/if}
      </h2>
      {#if plan !== undefined}
        {#if label !== undefined && label !== "builtin"}
          <span class="label">{label}</span>
        {/if}
        {#if plan.deletable}
          <span class="missing"
            ><IconWarning width="11" height="11" />file missing</span
          >
        {/if}
      {/if}
    {/snippet}
    {#snippet body()}
      {#if plan === undefined}
        <p class="text" role="alert">{folderState.planDetail}</p>
      {:else if !plan.deletable}
        <p class="text">
          <span class="mono">{plan.file}</span> is still in
          <span class="mono">{plan.folder}</span>, so bit does not delete its
          copy of <span class="mono strong">{plan.moment}</span>: bit never
          deletes or edits a file. {AGENT_DELETE_DISABLED_HINT}
        </p>
      {:else}
        <p class="text">
          bit drops its stored copy, and {name} falls back to bit's text. Its file
          is already gone from <span class="mono">{plan.folder}</span>; nothing
          on disk changes.
        </p>
        <ul class="notes">
          <li>
            Nothing else changes: the moment stays, and from the next time it is
            sent bit sends its own text.
          </li>
          {#if plan.otherTargets.length > 0}
            <li>
              Other targets that read this folder (<span class="mono strong"
                >{plan.otherTargets.join(", ")}</span
              >) will show it as file missing too.
            </li>
          {/if}
          <li>
            This can't be undone in bit. To send your own wording again, write
            the file again (Write a brief file) and Refresh.
          </li>
        </ul>
        {#if folderState.planDetail !== ""}
          <p class="text error" role="alert">{folderState.planDetail}</p>
        {/if}
      {/if}
    {/snippet}
    {#snippet footer()}
      {#if plan !== undefined && plan.deletable}
        <Button
          variant="outline"
          onclick={close}
          disabled={folderState.deleting}>Cancel</Button
        >
        <Button
          variant="danger"
          loading={folderState.deleting}
          onclick={confirm}
        >
          <IconTrash width="12" height="12" />Delete and use bit's text
        </Button>
      {:else}
        <Button variant="outline" onclick={close}>Close</Button>
      {/if}
    {/snippet}
  </Modal>
{/if}

<style>
  .title {
    margin: 0;
    color: var(--text-base);
    font: 530 17px/24px var(--font-sans);
  }
  .label,
  .missing {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 5px;
    box-sizing: border-box;
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .label {
    height: 20px;
    padding: 0 7px;
    border: 1px solid var(--border-strong);
    border-radius: 4px;
    color: var(--text-base);
  }
  .missing {
    height: 20px;
    padding: 0 7px 0 5px;
    border: 1px solid var(--state-border-warning);
    border-radius: 10px;
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
  }
  .text {
    margin: 0 0 14px;
    color: var(--text-muted);
    font: 400 13px/21px var(--font-sans);
  }
  .text.error {
    color: var(--state-fg-danger);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .strong {
    color: var(--text-base);
  }
  .notes {
    margin: 0;
    padding-left: 12px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .notes li + li {
    margin-top: 6px;
  }
</style>
