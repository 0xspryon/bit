<script lang="ts">
  /**
   * Delete an agent, and what happens where it was used (A10 T7b, bug-forge D).
   *
   * Opened from a file-missing row's Delete…, its ··· menu, or a definition's header: the
   * server's plan names every place the agent is used and what happens there — challenger
   * rows dropped, intent worker entries dropped, a required role falling back to bit's
   * default-named agent — or why the delete is refused. **Delete is offered only once the
   * agent's file is missing** (the operator's decision): bit removes the record from its
   * database and never touches a file, so nothing on disk changes. Other targets reading the
   * same folder are named: they show it as file missing too, and each deletes its own copy.
   *
   * The heading is A10 T7b's: "Delete <name>?" with the name in mono and the role and
   * file-missing chips inline beside it (fix 1, N1).
   */
  import { AGENT_DELETE_DISABLED_HINT } from "@bit/contracts";
  import { roleSpec } from "@bit/prompts";

  import Button from "./Button.svelte";
  import Modal from "./Modal.svelte";
  import { IconInfoCircle, IconLock, IconTrash, IconWarning } from "../icons";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let folderState = $derived(app.agentFolder);
  let plan = $derived(folderState.plan);
  let open = $derived(plan !== undefined || folderState.planDetail !== "");
  // A file still in the folder is the first reason, before any setting's (fix 1, M1).
  let refused = $derived(
    plan?.deletable === false ? null : (plan?.refusal ?? null),
  );

  const close = () => folderState.closeDelete();
  const confirm = async () => {
    const name = plan?.name ?? "";
    if (await folderState.confirmDelete()) {
      // A deleted definition's own page has nothing left to show: back to the list.
      if (app.openAgentName === name) app.openAgent("");
    }
  };
</script>

{#if open}
  <Modal
    title={plan === undefined
      ? "Delete"
      : refused !== null
        ? `Can't delete ${plan.name}`
        : !plan.deletable
          ? `${plan.name} is not deleted`
          : `Delete ${plan.name}?`}
    onclose={close}
    width={600}
    maxHeight={720}
  >
    {#snippet heading()}
      <h2 class="title">
        {#if plan === undefined}Delete{:else if refused !== null}Can't delete
          <span class="mono">{plan.name}</span>{:else if !plan.deletable}<span
            class="mono">{plan.name}</span
          > is not deleted{:else}Delete <span class="mono">{plan.name}</span
          >?{/if}
      </h2>
      {#if plan !== undefined}
        <span class="role"
          ><IconLock width="11" height="11" />{roleSpec(plan.role).label}</span
        >
        {#if plan.state === "file_missing"}
          <span class="missing"
            ><IconWarning width="11" height="11" />file missing</span
          >
        {:else if plan.state === "file_not_offered"}
          <span class="missing"
            ><IconWarning width="11" height="11" />not offered</span
          >
        {/if}
      {/if}
    {/snippet}
    {#snippet body()}
      {#if plan === undefined}
        <p class="text" role="alert">{folderState.planDetail}</p>
      {:else}
        {#if refused !== null}
          <p class="text">{refused.reason}</p>
          <div class="box warning">
            <p class="box-head">
              <IconWarning width="13" height="13" />Refused · no default to fall
              back to
            </p>
            {#each refused.places as place (place.where)}
              <div class="place">
                <span class="where">{place.where}</span>
                <span class="what">{place.what}</span>
              </div>
            {/each}
          </div>
        {:else if !plan.deletable}
          <p class="text">
            <span class="mono">{plan.file}</span> is still in
            <span class="mono">{plan.folder}</span>, so bit does not delete
            <span class="mono strong">{plan.name}</span>: bit never deletes or
            edits a file. {AGENT_DELETE_DISABLED_HINT}
          </p>
        {:else}
          <p class="text">
            bit removes <span class="mono strong">{plan.name}</span> from its
            database. Its file is already gone from
            <span class="mono">{plan.folder}</span>; nothing on disk changes.
          </p>
          {#if plan.places.length > 0}
            <div class="box warning">
              <p class="box-head">
                <IconWarning width="13" height="13" />Where it is used, and what
                happens there:
              </p>
              {#each plan.places as place (place.where)}
                <div class="place">
                  <span class="where">{place.where}</span>
                  <span class="what">{place.what}</span>
                </div>
              {/each}
            </div>
          {:else}
            <div class="box">
              <p class="box-head">
                <IconInfoCircle width="13" height="13" />Not used anywhere: no
                setting changes.
              </p>
            </div>
          {/if}
          <ul class="notes">
            <li>
              Running work finishes on the text it started with; nothing new
              starts on it.
            </li>
            {#if plan.otherTargets.length > 0}
              <li>
                Other targets that read this folder (<span class="mono strong"
                  >{plan.otherTargets.join(", ")}</span
                >) will show it as file missing too.
              </li>
            {/if}
            <li>
              This can't be undone in bit. Put a file named
              <span class="mono">{plan.name}</span> back in the folder and Refresh
              to load it again.
            </li>
          </ul>
          {#if folderState.planDetail !== ""}
            <p class="text error" role="alert">{folderState.planDetail}</p>
          {/if}
        {/if}
      {/if}
    {/snippet}
    {#snippet footer()}
      {#if plan !== undefined && refused === null && plan.deletable}
        <Button
          variant="outline"
          onclick={close}
          disabled={folderState.deleting}>Cancel</Button
        >
        <Button
          variant="danger"
          loading={folderState.deleting}
          onclick={() => void confirm()}
        >
          <IconTrash width="12" height="12" />Delete {plan.name}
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
  .role,
  .missing {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 5px;
    box-sizing: border-box;
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .role {
    height: 22px;
    padding: 0 8px;
    border-radius: 4px;
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  .role :global(svg) {
    color: var(--icon-faint);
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
  .box {
    display: flex;
    flex-direction: column;
    padding: 12px 16px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-deep);
  }
  .box.warning {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
  }
  .box-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding-bottom: 10px;
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .box.warning .box-head :global(svg) {
    color: var(--state-fg-warning);
  }
  .place {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 0 10px 18px;
    border-top: 1px solid var(--border-muted);
  }
  .where {
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .what {
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .notes {
    margin: 14px 0 0;
    padding-left: 12px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .notes li + li {
    margin-top: 6px;
  }
</style>
