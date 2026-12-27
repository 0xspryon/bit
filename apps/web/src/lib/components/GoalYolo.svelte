<script lang="ts">
  /**
   * YOLO mode on a goal's Overview (round yolo1): the switch, and the dialog it opens.
   *
   * On asks first, with **Prepare in chat** beside **Turn on now**: the goal agent asks only
   * about what could stop the goal, saves it, and asks to turn it on. Off needs no question:
   * nothing more is decided for the operator, and what runs goes on. A refusal says what the
   * goal needs first, with the way to its settings.
   */
  import {
    goalNeverStarted,
    type GoalView,
    type GoalSettings,
  } from "@bit/contracts";
  import { tick } from "svelte";

  import type { App } from "../app.svelte";
  import Button from "./Button.svelte";
  import Modal from "./Modal.svelte";
  import PlaceLink from "./PlaceLink.svelte";
  import When from "./When.svelte";

  let { app, goal }: { app: App; goal: GoalView } = $props();

  let on = $derived(goal.yolo !== undefined);
  let settings: GoalSettings | undefined = $derived(
    app.goalSettings.goal?.goalId === goal.goalId
      ? app.goalSettings.goal.settings
      : undefined,
  );
  /** When it starts to apply, by what the goal does now. */
  let starts = $derived(
    goal.status === "paused"
      ? `The goal is ${goalNeverStarted(goal) ? "not started" : "paused"}, so this begins when you ${goalNeverStarted(goal) ? "start" : "resume"} it.`
      : "It applies from the next round, which starts now or right after the one that runs.",
  );

  /** Prepare in chat, then the cursor in the message, which is the operator's to change. */
  async function prepare(): Promise<void> {
    app.prepareYolo();
    await tick();
    document.getElementById("goal-message")?.focus();
  }
</script>

{#snippet settingsLink()}
  <PlaceLink
    {app}
    place={{
      kind: "goal",
      targetId: app.viewTargetId,
      goalId: goal.goalId,
      tab: "settings",
    }}>Open the goal's settings</PlaceLink
  >
{/snippet}

<section aria-labelledby="goal-yolo" data-part="yolo">
  <h2 id="goal-yolo">YOLO mode</h2>
  <div class="row">
    <label class="switch" for="goal-yolo-switch">
      <!-- The server's answer moves it: a press that was refused leaves it where it was. -->
      <input
        id="goal-yolo-switch"
        type="checkbox"
        role="switch"
        checked={on}
        disabled={app.yolo.busy}
        aria-labelledby="goal-yolo"
        aria-describedby="goal-yolo-about"
        onclick={(event) => {
          event.preventDefault();
          if (on) void app.yolo.set(false);
          else app.yolo.openDialog();
        }}
      />
      <span class="track" aria-hidden="true"></span>
    </label>
    <div class="about" id="goal-yolo-about">
      {#if goal.yolo !== undefined}
        <p>
          On since <When at={goal.yolo.since} />{goal.yolo.by === "chat"
            ? ", turned on in the chat"
            : ""}. Nothing of this goal waits for your decision, except critical
          actions, questions in a chat, and an intent that three workers in a
          row left with nothing recorded.
        </p>
        {#if goal.yolo.fallbackProblem !== undefined}
          <p class="problem" role="status">
            The fallback main agent cannot stand in now: {goal.yolo
              .fallbackProblem} YOLO mode stays on, and the main agent goes on alone.
          </p>
        {/if}
      {:else}
        <p>
          Off. What needs your decision waits for you. On, the goal's own agents
          decide it, and you can overrule them.
        </p>
      {/if}
      {#if app.yolo.detail !== "" && !app.yolo.dialogOpen}
        <p class="refused" role="alert">{app.yolo.detail}</p>
      {/if}
    </div>
  </div>
</section>

{#if app.yolo.dialogOpen && !on}
  <Modal
    title="Turn on YOLO mode?"
    onclose={() => app.yolo.closeDialog()}
    closeDisabled={app.yolo.busy}
    refusal={app.yolo.detail}
    refusalMore={app.yolo.needsFallback ? settingsLink : undefined}
  >
    {#snippet body()}
      <div class="dialog">
        <p>The goal then runs without waiting for you:</p>
        <ul>
          <li>
            <strong>The main agent decides</strong> proposed intents, side-quests,
            its own questions and stopped workers. An intent that three workers in
            a row left with nothing recorded waits for you.
          </li>
          <li><strong>The butler judges</strong> proposed constraints.</li>
          <li>
            <strong>A positive or a report nobody could check</strong> is tried once
            more, then left unchecked. It supports no finding until you check it.
          </li>
          <li>
            <strong>Still yours:</strong> critical actions, the scope, and what agents
            may do with services they reach. Agents can still pause the goal.
          </li>
        </ul>
        <p>
          Each decision is listed on Overview with its reason, and you can
          overrule it.
        </p>
        <p data-part="starts">
          {starts}
          {#if settings !== undefined && !settings.planAutomatically}
            Plan automatically is off: after the first round, a round starts
            only when you press Plan next, and an approved or new intent only
            when you press Run.
          {/if}
          {#if settings?.requireApproval === true}
            “New intents need my approval” is off for as long as YOLO mode is
            on.
          {/if}
        </p>
        <p>
          <strong>Prepare in chat</strong> lets the goal agent ask you first about
          what could stop the goal while you are away.
        </p>
      </div>
    {/snippet}
    {#snippet footer()}
      <Button
        variant="quiet"
        disabled={app.yolo.busy}
        onclick={() => app.yolo.closeDialog()}>Cancel</Button
      >
      <Button
        variant="outline"
        disabled={app.yolo.busy}
        onclick={() => void prepare()}>Prepare in chat</Button
      >
      <Button
        variant="primary"
        loading={app.yolo.busy}
        onclick={() => void app.yolo.set(true)}>Turn on now</Button
      >
    {/snippet}
  </Modal>
{/if}

<style>
  section {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  h2 {
    margin: 0;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .row {
    display: flex;
    align-items: flex-start;
    gap: 12px;
  }
  .about {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 4px;
  }
  .about p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .about .problem {
    color: var(--state-fg-warning);
  }
  .about .refused {
    color: var(--state-fg-danger);
  }
  /* The settings form's switch. */
  .switch {
    position: relative;
    display: inline-flex;
    flex: none;
    cursor: pointer;
  }
  .switch input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
  }
  .track {
    position: relative;
    width: 34px;
    height: 20px;
    border-radius: 10px;
    background: var(--bg-layer-03);
    transition: background var(--dur-hover) ease-out;
  }
  .track::after {
    content: "";
    position: absolute;
    top: 3px;
    left: 3px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--text-muted);
    transition: transform var(--dur-hover) ease-out;
  }
  .switch input:checked + .track {
    background: var(--bg-inverse);
  }
  .switch input:checked + .track::after {
    transform: translateX(14px);
    background: var(--text-inverse);
  }
  .switch input:focus-visible + .track {
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
  }
  .switch input:disabled + .track {
    opacity: 0.5;
  }
  .dialog {
    display: flex;
    flex-direction: column;
    gap: 12px;
    color: var(--text-muted);
    font: 400 13px/20px var(--font-sans);
  }
  .dialog p {
    margin: 0;
  }
  .dialog ul {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding-left: 18px;
  }
  .dialog strong {
    color: var(--text-base);
    font-weight: 500;
  }
</style>
