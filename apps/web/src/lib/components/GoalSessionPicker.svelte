<script lang="ts">
  /**
   * The Chat tab's session picker (A9 H2b, goal-loop slice 6a).
   *
   * Names the open goal-agent session with its state dot — warning while it needs the
   * operator — and opens "Sessions for this goal · N": each session, most recently active
   * first, with its state and when it was last active, an End control for one still open,
   * and New session at the end. New session is also the `+` beside the picker.
   *
   * Picking a session swaps the transcript below and ends nothing: the session left keeps
   * its harness session and its credential. End is the only thing here that ends one, and
   * the server revokes its credential when it does.
   */
  import { tick } from "svelte";

  import ConfirmAction from "./ConfirmAction.svelte";
  import { IconAngleDown, IconPlus } from "../icons";
  import { FULL_PERMISSIONS_TITLE } from "../agentSessions";
  import { composing } from "../composing";
  import { sessionName, sessionStateLabel, sessionWhen } from "../goalFormat";
  import type { App } from "../app.svelte";

  let { app, disabled = false }: { app: App; disabled?: boolean } = $props();

  let open = $state(false);
  let toggle = $state<HTMLButtonElement | undefined>(undefined);
  let panel = $state<HTMLDivElement | undefined>(undefined);

  let sessions = $derived(
    app.goalSessionsGoalId === app.openGoalId ? app.goalSessions : [],
  );
  let current = $derived(app.goalChatSessionView);
  let name = $derived(
    app.goalNewSession
      ? "New session"
      : current === undefined
        ? sessions.length === 0
          ? "First session"
          : "Session"
        : sessionName(current, sessions),
  );
  let shownState = $derived(app.goalNewSession ? undefined : current?.state);

  async function show(): Promise<void> {
    open = true;
    void app.loadGoalSessions(app.openGoalId);
    await tick();
    panel
      ?.querySelector<HTMLElement>("[aria-current='true'], button.row")
      ?.focus();
  }

  function hide(refocus = true): void {
    open = false;
    if (refocus) void tick().then(() => toggle?.focus());
  }

  function onkeydown(event: KeyboardEvent): void {
    if (event.key !== "Escape" || composing(event)) return;
    event.preventDefault();
    event.stopPropagation();
    hide();
  }

  function onfocusout(event: FocusEvent): void {
    const next = event.relatedTarget;
    if (
      next instanceof Node &&
      (panel?.contains(next) || toggle?.contains(next))
    )
      return;
    if (next === null) return;
    hide(false);
  }

  function pick(goalSessionId: string): void {
    app.openGoalSession(goalSessionId);
    hide();
  }

  /** The session End asks about (fix 1: it cannot be undone, so it is confirmed once). */
  let ending = $state<{ id: string; name: string } | undefined>(undefined);

  function askEnd(id: string, label: string): void {
    ending = { id, name: label };
    hide(false);
  }

  async function confirmEnd(): Promise<void> {
    const which = ending;
    if (which === undefined) return;
    await app.endGoalSession(which.id);
    ending = undefined;
    // Back on the picker, never on BODY (fix 1).
    await tick();
    toggle?.focus();
  }

  function cancelEnd(): void {
    ending = undefined;
    void tick().then(() => toggle?.focus());
  }

  function fresh(): void {
    app.startNewGoalSession();
    hide(false);
    void tick().then(() => document.getElementById("goal-message")?.focus());
  }
</script>

<div class="sessions">
  <button
    bind:this={toggle}
    type="button"
    class="picker"
    aria-haspopup="dialog"
    aria-expanded={open}
    title="Sessions for this goal"
    {disabled}
    onclick={() => (open ? hide() : void show())}
  >
    {#if shownState !== undefined}
      <span
        class={["dot", `is-${shownState}`]}
        aria-label={sessionStateLabel(shownState)}
        role="img"
      ></span>
    {/if}
    <span class="name">{name}</span>
    {#if current !== undefined && !app.goalNewSession}
      <span class="when">{sessionWhen(current.lastActiveAt)}</span>
    {/if}
    <IconAngleDown width="12" height="12" aria-hidden="true" />
  </button>
  <button
    type="button"
    class="new"
    aria-label="New session"
    title="New session"
    {disabled}
    onclick={fresh}
  >
    <IconPlus width="12" height="12" />
  </button>

  {#if open}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      bind:this={panel}
      class="panel"
      role="dialog"
      aria-label="Sessions for this goal"
      tabindex="-1"
      {onkeydown}
      {onfocusout}
    >
      <p class="title">Sessions for this goal · {sessions.length}</p>
      {#if app.goalSessionsDetail !== ""}
        <p class="detail" role="alert">{app.goalSessionsDetail}</p>
      {/if}
      <ul>
        {#each sessions as session (session.goalSessionId)}
          {@const isCurrent =
            !app.goalNewSession &&
            session.goalSessionId === app.goalChatSession}
          <li class={["entry", isCurrent && "is-current"]}>
            <button
              type="button"
              class="row"
              aria-current={isCurrent ? "true" : undefined}
              onclick={() => pick(session.goalSessionId)}
            >
              <span class="line">
                <span class="name">{sessionName(session, sessions)}</span>
                {#if session.fullPermissions}
                  <!-- Goal-loop slice 6b: this agent may run any tool without asking. -->
                  <span class="full-permissions" title={FULL_PERMISSIONS_TITLE}
                    >Full permissions</span
                  >
                {/if}
              </span>
              <span class={["state", `is-${session.state}`]}>
                <span class={["dot", `is-${session.state}`]} aria-hidden="true"
                ></span>
                {sessionStateLabel(session.state)} · {sessionWhen(
                  session.lastActiveAt,
                )}
              </span>
            </button>
            {#if session.state !== "ended"}
              <button
                type="button"
                class="end"
                disabled={app.goalSessionEnding !== ""}
                aria-label="End {sessionName(session, sessions)}"
                title="End this session: its harness session ends and its credential is revoked"
                onclick={() =>
                  askEnd(session.goalSessionId, sessionName(session, sessions))}
              >
                {app.goalSessionEnding === session.goalSessionId
                  ? "Ending…"
                  : "End"}
              </button>
            {/if}
          </li>
        {/each}
      </ul>
      {#if app.goalSessionEndDetail !== ""}
        <p class="detail" role="alert">{app.goalSessionEndDetail}</p>
      {/if}
      <button type="button" class="new-row" onclick={fresh}>
        <IconPlus width="12" height="12" aria-hidden="true" />
        New session
      </button>
    </div>
  {/if}
</div>

{#if ending !== undefined}
  <ConfirmAction
    title="End {ending.name}?"
    confirmLabel="End session"
    workingLabel="Ending…"
    tone="danger"
    working={app.goalSessionEnding !== ""}
    onconfirm={() => void confirmEnd()}
    oncancel={cancelEnd}
  >
    {#snippet body()}
      Its harness session ends and its credential is revoked, so it takes no
      further message; a critical action it has waiting is withdrawn. What was
      said stays readable. This cannot be undone.
    {/snippet}
  </ConfirmAction>
{/if}

<style>
  .sessions {
    position: relative;
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .picker {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    max-width: 100%;
    height: 32px;
    padding: 0 10px;
    border: 1px solid var(--border-muted);
    border-radius: var(--radius-sm);
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
    cursor: pointer;
  }
  .picker .name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .when {
    flex: none;
    color: var(--text-muted);
    font-size: 12px;
  }
  .new {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border: 1px solid var(--border-muted);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;
  }
  .picker:focus-visible,
  .new:focus-visible,
  .row:focus-visible,
  .end:focus-visible,
  .new-row:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .picker:disabled,
  .new:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .dot {
    flex: none;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--text-faint);
  }
  .dot.is-needs_attention {
    background: var(--state-fg-warning);
  }
  .dot.is-running {
    background: var(--text-base);
  }
  .dot.is-ended {
    background: transparent;
    border: 1px solid var(--text-faint);
  }
  .panel {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    z-index: 20;
    display: flex;
    flex-direction: column;
    gap: 4px;
    width: min(420px, 90vw);
    max-height: 60vh;
    padding: 8px;
    overflow: auto;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
    box-shadow: 0 8px 24px rgb(0 0 0 / 0.25);
  }
  .title {
    margin: 0;
    padding: 4px 6px 6px;
    color: var(--text-muted);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .detail {
    margin: 0;
    padding: 0 6px;
    color: var(--state-fg-danger);
    font-size: 12px;
  }
  ul {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .entry {
    display: flex;
    align-items: center;
    gap: 6px;
    border-radius: var(--radius-sm);
  }
  .entry.is-current {
    background: var(--bg-layer-02);
  }
  .row {
    display: flex;
    flex: 1;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    min-width: 0;
    padding: 6px 8px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-base);
    text-align: left;
    cursor: pointer;
  }
  .row:hover {
    background: var(--overlay-hover);
  }
  .line {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    max-width: 100%;
  }
  .full-permissions {
    flex: none;
    padding: 0 6px;
    border: 1px solid var(--state-border-warning);
    border-radius: var(--radius-sm);
    color: var(--state-fg-warning);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .row .name {
    overflow: hidden;
    font: 500 13px/18px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .state {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-muted);
    font-size: 12px;
  }
  .state.is-needs_attention {
    color: var(--state-fg-warning);
  }
  .end {
    flex: none;
    padding: 2px 8px;
    border: 1px solid var(--border-muted);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-muted);
    font: 500 12px/18px var(--font-sans);
    cursor: pointer;
  }
  .end:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .new-row {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-top: 4px;
    padding: 6px 8px;
    border: 0;
    border-top: 1px solid var(--border-muted);
    background: transparent;
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
    text-align: left;
    cursor: pointer;
  }
</style>
