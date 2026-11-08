<script lang="ts">
  /**
   * Target settings › Agents › one definition (A10 T3), or › Briefs › one brief (T4): reads
   * the record, and hands it to the form. The form's draft is keyed on the record's
   * generation, so a load, a save, a reset or a Reload replaces it with the server's text,
   * and nothing else does.
   */
  import { builtInDefinition } from "@bit/prompts";

  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import PromptEditorForm from "../components/PromptEditorForm.svelte";
  import { itemKeyOf } from "../prompts.svelte";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let prompts = $derived(app.prompts);
  let kind = $derived<"definition" | "brief">(
    app.targetSettingsPage === "agents" ? "definition" : "brief",
  );
  let key = $derived(itemKeyOf(kind, app.targetSettingsItem));
  let item = $derived(
    prompts.itemKey === key && prompts.itemTargetId === app.viewTargetId
      ? prompts.item
      : undefined,
  );
</script>

{#if item === undefined}
  <div class="waiting">
    {#if prompts.itemState === "missing" && prompts.itemKey === key}
      <!--
        Not found (fix 1, M3): an id bit never had, or one it does not offer yet — the
        challenger (goal-loop slice 4) or a brief whose moment does not exist. Never a form.
      -->
      {@const hiddenUntil =
        kind === "definition"
          ? builtInDefinition(app.targetSettingsItem)?.hiddenUntil
          : undefined}
      <h1 class="missing-title">
        {hiddenUntil !== undefined
          ? "This agent isn't available yet"
          : kind === "definition"
            ? "No such agent definition"
            : "No such brief"}
      </h1>
      <p class="quiet">
        {hiddenUntil !== undefined
          ? `bit doesn't run the ${app.targetSettingsItem} yet, so there is nothing to edit: it arrives with ${hiddenUntil}.`
          : kind === "definition"
            ? `This target has no agent definition '${app.targetSettingsItem}' to edit.`
            : `bit sends no brief '${app.targetSettingsItem}' today, so there is nothing to edit.`}
      </p>
      <a
        class="back"
        href={app.targetSettingsHref(app.targetSettingsPage)}
        onclick={(event) => {
          event.preventDefault();
          app.openTargetSettings(app.targetSettingsPage);
        }}>Back to {kind === "definition" ? "Agents" : "Briefs"}</a
      >
    {:else if prompts.itemState === "failed" && prompts.itemKey === key}
      <Banner tone="danger">{prompts.itemDetail}</Banner>
      <div class="actions">
        <Button
          onclick={() =>
            void prompts.loadItem(
              app.viewTargetId,
              kind,
              app.targetSettingsItem,
            )}>Try again</Button
        >
        <a
          class="back"
          href={app.targetSettingsHref(app.targetSettingsPage)}
          onclick={(event) => {
            event.preventDefault();
            app.openTargetSettings(app.targetSettingsPage);
          }}>Back to {kind === "definition" ? "Agents" : "Briefs"}</a
        >
      </div>
    {:else}
      <p class="quiet" role="status">
        Reading {kind === "definition"
          ? "this agent definition"
          : "this brief"}…
      </p>
    {/if}
  </div>
{:else}
  {#key `${key}:${String(prompts.generation)}`}
    <PromptEditorForm {app} {item} />
  {/key}
{/if}

<style>
  .waiting {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 12px;
    padding: 28px 32px;
  }
  .missing-title {
    margin: 0;
    color: var(--text-base);
    font: 600 20px/26px var(--font-sans);
  }
  .quiet {
    margin: 0;
    color: var(--text-faint);
    font-size: 13px;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 16px;
  }
  .back {
    color: var(--text-muted);
    font: 400 13px/18px var(--font-sans);
  }
</style>
