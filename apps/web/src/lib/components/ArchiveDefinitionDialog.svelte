<script lang="ts">
  /**
   * Archive a custom challenger or worker? (A10 T8) — the one dialog, opened from a row on
   * Agents and from the editor's ··· menu (slice 4a fix 1, decision 5). A worker's uses
   * include the open and claimed intents whose chain names it (slice 5b).
   *
   * It reads where the definition is used while it is open, and says so: archiving hides it
   * from pickers and new chains, and keeps it running wherever it is already used. `ondone`
   * is called after an archive that worked; where focus goes then is the caller's, because
   * the opener (a row's button, or the editor's menu) may be gone by then (fix 1, M1).
   */
  import type { DefinitionUse } from "@bit/contracts";

  import Button from "./Button.svelte";
  import Modal from "./Modal.svelte";
  import type { App } from "../app.svelte";

  let {
    app,
    id,
    version,
    oncancel,
    ondone,
  }: {
    app: App;
    id: string;
    version: number;
    oncancel: () => void;
    ondone: () => void;
  } = $props();

  let prompts = $derived(app.prompts);
  let uses = $state<readonly DefinitionUse[] | undefined>(undefined);
  let usesFailed = $state(false);

  $effect(() => {
    const target = app.viewTargetId;
    const definition = id;
    let current = true;
    uses = undefined;
    usesFailed = false;
    void prompts.definitionUsage(target, definition).then((read) => {
      if (!current) return;
      if (read === undefined) usesFailed = true;
      else uses = read;
    });
    return () => {
      current = false;
    };
  });

  const archive = async (): Promise<void> => {
    const done = await prompts.archiveDefinition(
      app.viewTargetId,
      id,
      version,
      true,
    );
    if (done) ondone();
  };
</script>

<Modal title={`Archive ${id}?`} onclose={oncancel}>
  {#snippet body()}
    <div class="dialog">
      {#if uses === undefined && !usesFailed}
        <p class="quiet" role="status">Reading where it is used…</p>
      {:else if usesFailed}
        <p class="quiet">
          Where it is used could not be read. Archiving still keeps it running
          wherever it is already used.
        </p>
      {:else if uses !== undefined && uses.length === 0}
        <p>
          Nothing uses it. Archive hides it from pickers; Restore brings it
          back.
        </p>
      {:else if uses !== undefined}
        <p>
          It disappears from pickers and new chains. It keeps running where it
          is already used, and can be restored from Agents › Archived.
        </p>
        <ul class="uses">
          {#each uses as use, index (index)}
            <li>
              <strong
                >{use.kind === "defaults"
                  ? "Goal defaults"
                  : use.kind === "intent"
                    ? "Intent"
                    : "Goal"}</strong
              >
              {#if use.kind === "intent" && use.question !== undefined}<span
                  class="question">{use.question}</span
                >{/if}
              {#if use.goalTitle !== null}<span class="quiet">
                  {use.kind === "intent" ? "in " : ""}{use.goalTitle}</span
                >{/if}
              — {use.position}{use.running ? " · running" : ""}
            </li>
          {/each}
        </ul>
      {/if}
      {#if prompts.indexActionDetail !== ""}
        <p class="bad" role="alert">{prompts.indexActionDetail}</p>
      {/if}
    </div>
  {/snippet}
  {#snippet footer()}
    <Button variant="quiet" onclick={oncancel}>Cancel</Button>
    <Button
      variant="danger"
      loading={prompts.indexBusy !== ""}
      onclick={() => void archive()}>Archive</Button
    >
  {/snippet}
</Modal>

<style>
  .dialog {
    display: flex;
    flex-direction: column;
    gap: 12px;
    font: 400 13px/19px var(--font-sans);
  }
  .dialog p {
    margin: 0;
  }
  .quiet {
    color: var(--text-faint);
  }
  .uses {
    margin: 0;
    padding-left: 18px;
    overflow-wrap: anywhere;
  }
  .bad {
    color: var(--state-fg-danger);
  }
</style>
