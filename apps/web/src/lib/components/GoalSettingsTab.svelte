<script lang="ts">
  /**
   * A goal's Settings tab (A9 H6): the defaults strip, then the shared settings sections.
   *
   * **The strip says where these settings came from** — "Started from goal defaults v7 ·
   * copied 3 Nov · changed since: planner chain" — and offers the two ways back and forth:
   * Reset to defaults copies the target's *current* defaults over this goal's settings, and
   * Save as defaults makes this goal's *saved* settings the target's next defaults version.
   * Both act on saved records, so both wait while the form has unsaved changes.
   *
   * No goal agent section and no title field: the goal agent's harness and model are picked
   * in the Chat tab's composer, and the title is the goal itself, on Overview.
   */
  import { dayText } from "../dates";
  import {
    goalIsOpen,
    missingAgentDefinitions,
    sectionLabel,
    type SettingsOrigin,
  } from "@bit/contracts";

  import Banner from "./Banner.svelte";
  import Button from "./Button.svelte";
  import ConfirmAction from "./ConfirmAction.svelte";
  import GoalReadsFrom from "./GoalReadsFrom.svelte";
  import GoalSettingsForm from "./GoalSettingsForm.svelte";
  import TargetRunLimitNote from "./TargetRunLimitNote.svelte";
  import { IconCopy, IconWarning } from "../icons";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let settingsState = $derived(app.goalSettings);
  let view = $derived(
    settingsState.goalId === app.openGoalId ? settingsState.goal : undefined,
  );
  let goal = $derived(app.openGoalView);
  let editable = $derived(goal !== undefined && goalIsOpen(goal.status));
  let dirty = $state(false);
  let confirming = $state<"reset" | "save" | "">("");

  let missing = $derived(
    view === undefined
      ? []
      : missingAgentDefinitions(view.settings, view.definitions),
  );

  // The app's one date form (bug-forge C2 fix 1, build 3).
  const day = (at: number) => dayText(at);

  const originText = (origin: SettingsOrigin) =>
    origin === "built_in"
      ? { from: "built-in defaults", version: "", copied: "" }
      : {
          from: "goal defaults",
          version: `v${String(origin.defaultsVersion)}`,
          copied: `copied ${day(origin.copiedAt)}`,
        };
</script>

<div class="tab">
  {#if view === undefined}
    {#if settingsState.goalState === "failed"}
      <Banner tone="danger">{settingsState.goalDetail}</Banner>
      <Button
        onclick={() =>
          void settingsState.loadGoal(app.viewTargetId, app.openGoalId)}
      >
        Try again
      </Button>
    {:else}
      <p class="quiet" role="status">Reading this goal's settings…</p>
    {/if}
  {:else}
    {@const origin = originText(view.origin)}
    <div class="strip">
      <IconCopy width="13" height="13" />
      <p>
        Started from
        {#if view.origin === "built_in"}
          {origin.from}
        {:else}
          <a
            href={app.targetSettingsHref()}
            onclick={(event) => {
              event.preventDefault();
              app.openTargetSettings();
            }}>{origin.from}</a
          >
          {origin.version} in Target settings · {origin.copied}
        {/if}
        {#if view.changedSince.length > 0}
          · changed since: {view.changedSince.map(sectionLabel).join(", ")}
        {:else}
          · unchanged since
        {/if}
      </p>
      <span class="grow"></span>
      <Button
        size="sm"
        variant="outline"
        disabled={!editable || dirty || settingsState.saving}
        title={dirty
          ? "Save or discard your changes first"
          : "Copy the target's current goal defaults over this goal's settings"}
        onclick={() => (confirming = "reset")}
      >
        Reset to defaults
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={dirty || settingsState.saving}
        title={dirty
          ? "Save or discard your changes first"
          : "Make these settings the target's goal defaults for new goals"}
        onclick={() => (confirming = "save")}
      >
        Save as defaults
      </Button>
    </div>

    {#if confirming === "reset"}
      <ConfirmAction
        title="Reset this goal's settings?"
        confirmLabel="Reset to defaults"
        workingLabel="Resetting…"
        working={settingsState.saving}
        onconfirm={async () => {
          await settingsState.resetGoal();
          confirming = "";
        }}
        oncancel={() => (confirming = "")}
      >
        {#snippet body()}
          <p class="confirm">
            This goal's settings are replaced by the target's current goal
            defaults{view.defaultsVersion === 0
              ? " (the built-in ones, since none are saved)"
              : ` (v${String(view.defaultsVersion)})`}. Changes apply from the
            next planner round.
          </p>
        {/snippet}
      </ConfirmAction>
    {:else if confirming === "save"}
      <ConfirmAction
        title="Save as the goal defaults?"
        confirmLabel="Save as defaults"
        workingLabel="Saving…"
        working={settingsState.saving}
        onconfirm={async () => {
          await settingsState.saveGoalAsDefaults();
          confirming = "";
        }}
        oncancel={() => (confirming = "")}
      >
        {#snippet body()}
          <p class="confirm">
            New goals on this target will start from these settings, as goal
            defaults v{String(view.defaultsVersion + 1)}. Goals that already
            exist keep their own.
          </p>
        {/snippet}
      </ConfirmAction>
    {/if}

    {#if !editable}
      <p class="ended">
        This goal has ended, so it keeps the settings it ended with.
      </p>
    {/if}
    {#if missing.length > 0}
      <p class="missing" role="note">
        <IconWarning width="12" height="12" />
        The chain names {missing.length === 1
          ? "an agent definition"
          : "agent definitions"} this server no longer has: {missing
          .map((id) => `'${id}'`)
          .join(", ")}.
      </p>
    {/if}

    <!-- Not a versioned setting (surface tree ST4): each link acts at once. -->
    <GoalReadsFrom {app} {editable} />

    {#key `${view.goalId}:${String(view.version)}`}
      <GoalSettingsForm
        settings={view.settings}
        definitions={view.definitions}
        briefingCeilingChars={settingsState.briefingCeiling}
        instances={app.harnesses}
        {editable}
        inYolo={app.openGoalView?.yolo !== undefined}
        saving={settingsState.saving}
        serverWarnings={view.warnings}
        refusal={settingsState.refusal}
        saved={settingsState.saved}
        bind:dirty
        ondefinition={(action) => app.definitionAction(action)}
        onsave={(next) => settingsState.saveGoal(next)}
        onreload={() => {
          settingsState.acknowledge();
          void settingsState.loadGoal(app.viewTargetId, app.openGoalId);
        }}
        onedit={() => {
          // A saved line, or a refusal of the rules (its problems are the draft's own
          // now), is put away by the next edit. A stale refusal keeps Reload.
          if (
            settingsState.saved !== "" ||
            settingsState.refusal?.stale === false
          ) {
            settingsState.acknowledge();
          }
        }}
      >
        {#snippet targetLimit(goalMax)}
          <TargetRunLimitNote
            {app}
            targetMax={view.targetMaxConcurrent}
            {goalMax}
            {editable}
          />
        {/snippet}
      </GoalSettingsForm>
    {/key}
  {/if}
</div>

<style>
  .tab {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .quiet {
    margin: 0;
    color: var(--text-faint);
    font-size: 13px;
  }
  .strip {
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: 900px;
    padding: 8px 8px 8px 14px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 10px;
    background: var(--bg-deep);
    color: var(--icon-muted);
  }
  .strip p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/18px var(--font-sans);
  }
  .strip a {
    color: var(--text-base);
  }
  /* A9 H6: the two actions on one line each, never wrapped. */
  .strip :global(.btn) {
    min-height: 28px;
    white-space: nowrap;
    border-color: var(--border-base);
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  .grow {
    flex: 1;
  }
  .confirm {
    margin: 0;
    font: 400 13px/20px var(--font-sans);
    color: var(--text-muted);
  }
  .ended,
  .missing {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0;
    font: 400 12px/16px var(--font-sans);
  }
  .ended {
    color: var(--text-muted);
  }
  .missing {
    color: var(--state-fg-warning);
  }
</style>
