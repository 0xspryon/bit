<script lang="ts">
  /**
   * Target settings › Goal defaults (A10 T1): a settings record, not a goal — no status,
   * chat, rounds or intents, and no goal header, tabs or switcher. It is one page of
   * {@link TargetSettings}, which draws the settings nav beside it.
   *
   * The same settings sections as a goal's Settings tab ({@link GoalSettingsForm}), plus the
   * Goal agent default. A new goal copies this record the moment it is created; editing it
   * never changes a goal that already exists.
   *
   * **A definition the record names that the server no longer has is flagged here**, at the
   * top and on its row: a goal created now copies the reference as it is rather than failing
   * or quietly substituting another agent, so this page is where the operator finds out.
   */
  import { dayText } from "../dates";
  import {
    MAX_CONCURRENT,
    MIN_CONCURRENT,
    missingAgentDefinitions,
  } from "@bit/contracts";

  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import ConfirmAction from "../components/ConfirmAction.svelte";
  import GoalSettingsForm from "../components/GoalSettingsForm.svelte";
  import { IconCopy } from "../icons";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let settingsState = $derived(app.goalSettings);
  let view = $derived(
    settingsState.defaultsTargetId === app.viewTargetId
      ? settingsState.defaults
      : undefined,
  );
  let dirty = $state(false);
  let confirming = $state(false);
  /**
   * "Run at most (whole target)" being edited (goal port W1): saved on its own, since it is a
   * fact about the target rather than a goal setting a new goal copies.
   */
  let limitDraft = $state<number | undefined>(undefined);
  let limitShown = $derived(limitDraft ?? view?.targetMaxConcurrent ?? 1);
  let limitChanged = $derived(
    limitDraft !== undefined &&
      view !== undefined &&
      limitDraft !== view.targetMaxConcurrent,
  );
  let missing = $derived(
    view === undefined
      ? []
      : missingAgentDefinitions(view.settings, view.definitions),
  );

  // The app's one date form (bug-forge C2 fix 1, build 3).
  const day = (at: number) => dayText(at);

  let versionLine = $derived(
    view === undefined
      ? ""
      : view.version === 0 || view.updatedAt === null
        ? "built-in · never edited"
        : `v${String(view.version)} · edited by ${view.updatedBy === "operator" ? "you" : (view.updatedBy ?? "you")} · ${day(view.updatedAt)}`,
  );
</script>

<div class="page">
  <header class="head">
    <div class="titles">
      <h1>Goal defaults</h1>
      <p>
        What a new goal on {app.selected?.name ?? "this target"} starts with. A settings
        record, not a goal: no status, chat, rounds or intents.
      </p>
    </div>
    <div class="actions">
      {#if versionLine !== ""}<span class="version">{versionLine}</span>{/if}
      <Button
        size="sm"
        variant="outline"
        disabled={view === undefined || settingsState.saving || dirty}
        title={dirty
          ? "Save or discard your changes first"
          : "Replace these defaults with the built-in ones"}
        onclick={() => (confirming = true)}
      >
        Reset to built-in defaults
      </Button>
    </div>
  </header>

  <div class="body">
    {#if view === undefined}
      {#if settingsState.defaultsState === "failed"}
        <Banner tone="danger">{settingsState.defaultsDetail}</Banner>
        <Button
          onclick={() => void settingsState.loadDefaults(app.viewTargetId)}
        >
          Try again
        </Button>
      {:else}
        <p class="quiet" role="status">Reading this target's goal defaults…</p>
      {/if}
    {:else}
      <!-- The target's own cap sits above the banner about what is copied into each new goal: it is
           not copied (goal port D1, W1 review N1). -->
      <section class="run-limit" aria-labelledby="target-run-limit">
        <div class="about">
          <h3 id="target-run-limit">
            <label for="target-max-concurrent">Run at most (whole target)</label
            >
          </h3>
          <p class="own">The target's own setting: not copied into goals.</p>
          <p>
            How many worker attempts of all this target's goals run at the same
            time, beside each goal's own Run at most. Each attempt works in a
            folder of its own inside the target's; a chain's next worker takes
            the place of the one before it. A run over the cap waits for room —
            or, started by you, is refused naming what runs.
          </p>
        </div>
        <div class="control">
          <input
            id="target-max-concurrent"
            class="number"
            type="number"
            min={MIN_CONCURRENT}
            max={MAX_CONCURRENT}
            step="1"
            value={limitShown}
            disabled={settingsState.runLimitSaving}
            oninput={(event) => {
              limitDraft = event.currentTarget.valueAsNumber;
              settingsState.runLimitLine = "";
            }}
          />
          <span class="unit">attempts at once</span>
          <Button
            size="sm"
            disabled={!limitChanged || settingsState.runLimitSaving}
            onclick={async () => {
              if (limitDraft === undefined) return;
              if (await settingsState.saveRunLimit(limitDraft))
                limitDraft = undefined;
            }}
          >
            {settingsState.runLimitSaving ? "Saving…" : "Save cap"}
          </Button>
          {#if settingsState.runLimitLine !== ""}
            <p
              class={["limit-line", settingsState.runLimitRefused && "refused"]}
              role={settingsState.runLimitRefused ? "alert" : "status"}
            >
              {settingsState.runLimitLine}
            </p>
          {/if}
        </div>
      </section>

      <div class="note">
        <IconCopy width="13" height="13" />
        <p>
          <strong>Copied into each new goal when it is created.</strong> Changing
          these never changes goals that already exist; a goal's Settings tab shows
          which version it started from.
        </p>
      </div>

      {#if missing.length > 0}
        <Banner tone="warning">
          The planner chain names {missing.length === 1
            ? "an agent definition"
            : "agent definitions"} this server no longer has: {missing
            .map((id) => `'${id}'`)
            .join(", ")}. A goal created now copies the chain as it is; pick
          another definition on the flagged row and save.
        </Banner>
      {/if}

      {#key `${view.targetId}:${String(view.version)}`}
        <GoalSettingsForm
          settings={view.settings}
          definitions={view.definitions}
          briefingCeilingChars={settingsState.briefingCeiling}
          instances={app.harnesses}
          editable={true}
          showGoalAgent={true}
          saving={settingsState.saving}
          serverWarnings={view.warnings}
          refusal={settingsState.refusal}
          saved={settingsState.saved}
          bind:dirty
          ondefinition={(action) => app.definitionAction(action)}
          onsave={(next) => settingsState.saveDefaults(next)}
          onreload={() => {
            settingsState.acknowledge();
            void settingsState.loadDefaults(app.viewTargetId);
          }}
          onedit={() => {
            // A saved line, or a refusal of the rules (its problems are the draft's
            // own now), is put away by the next edit. A stale refusal keeps Reload.
            if (
              settingsState.saved !== "" ||
              settingsState.refusal?.stale === false
            ) {
              settingsState.acknowledge();
            }
          }}
        />
      {/key}

      {#if confirming}
        <ConfirmAction
          title="Reset to built-in defaults?"
          confirmLabel="Reset to built-in defaults"
          workingLabel="Resetting…"
          working={settingsState.saving}
          onconfirm={async () => {
            await settingsState.saveDefaults(view.builtIn);
            confirming = false;
          }}
          oncancel={() => (confirming = false)}
        >
          {#snippet body()}
            <p class="confirm">
              The goal defaults become the built-in ones: the main agent alone,
              on the server's default harness, model and thinking. It is saved
              as v{String(view.version + 1)}; goals that already exist keep
              their own settings.
            </p>
          {/snippet}
        </ConfirmAction>
      {/if}
    {/if}
  </div>
</div>

<style>
  .page {
    --edge: 32px;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: 24px;
    padding: 28px var(--edge) 20px;
    border-bottom: 1px solid var(--border-muted);
  }
  .titles {
    display: flex;
    flex: 1 1 360px;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  h1 {
    margin: 0;
    color: var(--text-base);
    font: 600 22px/28px var(--font-sans);
    letter-spacing: -0.01em;
  }
  .titles p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .actions {
    display: flex;
    flex: 0 1 auto;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }
  .version {
    color: var(--text-faint);
    font: 400 12px/1 var(--font-mono);
    white-space: nowrap;
  }
  .body {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 16px;
    min-height: 0;
    padding: 20px var(--edge) 0;
    overflow: auto;
    /* The run limit stacks as the form's rows do (ST3c, item 18). */
    container: defaults-body / inline-size;
  }
  .quiet {
    margin: 0;
    color: var(--text-faint);
    font-size: 13px;
  }
  .run-limit {
    display: grid;
    grid-template-columns: 248px minmax(0, 1fr);
    gap: 16px;
    align-items: start;
    padding: 4px 0 14px;
    border-bottom: 1px solid var(--border-muted);
  }
  @container defaults-body (max-width: 624px) {
    .run-limit {
      grid-template-columns: minmax(0, 1fr);
      gap: 10px;
    }
  }
  .run-limit h3 {
    margin: 0;
    color: var(--text-base);
    font: 600 13px/18px var(--font-sans);
  }
  .about {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .about p {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .about .own {
    color: var(--text-faint);
    font-weight: 500;
  }
  .control {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    min-height: 28px;
    min-width: 0;
  }
  /* As the goal settings form draws its number fields. */
  .number {
    width: 80px;
    height: 32px;
    padding: 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 400 13px/1 var(--font-mono);
  }
  .number:disabled {
    opacity: 0.6;
  }
  .unit {
    color: var(--text-muted);
    font: 400 13px/18px var(--font-sans);
  }
  .limit-line {
    flex-basis: 100%;
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .limit-line.refused {
    color: var(--state-fg-danger);
  }
  .note {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    max-width: 900px;
    padding: 12px 14px;
    box-sizing: border-box;
    border: 1px dashed var(--border-strong);
    border-radius: 10px;
    color: var(--icon-muted);
  }
  .note p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .note strong {
    color: var(--text-base);
    font-weight: 600;
  }
  .confirm {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
</style>
