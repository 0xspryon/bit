<script lang="ts">
  /**
   * The open goal's intents: what is to be investigated, and the one control that runs it.
   *
   * **An intent is a direction, not a job.** It is a question a bounded test could speak to,
   * anchored to evidence that already exists (or to nothing, which is a new top-level
   * direction), and it lives under one goal. Running it starts an *attempt* against it; the
   * attempt is where the harness, the model and the outcome are recorded, and this list
   * never claims to know them. That is why a suggestion is shown *as a suggestion* — the
   * intent's advice about where it would like to run — and never in the place a fact about
   * a run would go.
   *
   * **Every status has a sentence, and a disabled control is never unexplained.** An open
   * intent offers "Run this intent". A claimed one says a run is working on it, naming the
   * attempt, and offers nothing: the running strip under the page is the control for that
   * run, and a second "Run" here would be a button the server is certain to refuse. An
   * intent under an ended goal says why it cannot run. An answered or abandoned one says
   * that.
   *
   * **"Run this intent" does not run it.** It aims the run box at the row (see
   * {@link ComposeBox}), where the existing harness and model picker is and where the
   * operator confirms. Starting a run is a commitment of a worker against somebody's
   * systems, and one click on a list row is too little ceremony for it.
   *
   * ## The add form
   *
   * A question, optionally anchors chosen from this goal's recorded observations, and
   * optionally the untested dimension this intent exists to answer. The choices are
   * sentences — the claim that was tested, how it came out — because an observation id is
   * not something an operator can be expected to recognise. A refusal is shown as the server
   * wrote it: the store's anchoring refusals say what the offending id actually is and what
   * to do instead, and a paraphrase would lose the instruction.
   *
   * **Approve and Reopen** (goal-loop slice 4a) take the button they were pressed on away
   * with the status that offered it, so focus moves on deliberately (fix 1, M1): to the
   * card's new first control — "Run this intent" — or to the card itself, never the page.
   * Every row button names its intent (L8).
   */
  import { tick } from "svelte";

  import {
    goalIsOpen,
    goalNeverStarted,
    type IntentView,
  } from "@bit/contracts";

  import Button from "./Button.svelte";
  import IntentDetails from "./IntentDetails.svelte";
  import IntentDialogs from "./IntentDialogs.svelte";
  import MenuButton from "./MenuButton.svelte";
  import {
    INTENT_STATUS_FILTER,
    intentActionLabel,
    intentActions,
    intentOutcomeGlyph,
    intentStatusLabel,
    resumableAttempt,
    resumeWorkerIndex,
    startedAutomatically,
    type IntentAction,
  } from "../goalFormat";
  import { IconEllipsis } from "../icons";
  import { ATTEMPT_FOCUS_MS, type App } from "../app.svelte";

  let { app }: { app: App } = $props();

  /** Approve or Reopen, then focus on the card's first control, or the card (M1). */
  const move = async (
    intentId: string,
    kind: "approve" | "reopen",
  ): Promise<void> => {
    await app.moveIntent(intentId, kind);
    await tick();
    // The menu the action came from is still there (its items changed with the status):
    // focus goes back to it, so the keyboard stays on the row.
    const row = document.querySelector<HTMLElement>(
      `tr[data-intent="${CSS.escape(intentId)}"]`,
    );
    (
      row?.querySelector<HTMLElement>(".row-menu") ??
      row?.querySelector<HTMLElement>("button.expand")
    )?.focus();
  };

  /**
   * After Stop worker… (fix 2, L-1): the control that was pressed is gone with the stop, so
   * once the list shows the intent no longer claimed, focus goes to its Resume in another
   * worker… when its details are open, else to its row's menu — never the page.
   */
  $effect(() => {
    const want = app.stopFocus;
    if (want === null) return;
    if (Date.now() - want.at > ATTEMPT_FOCUS_MS) {
      app.stopFocus = null;
      return;
    }
    const intent = app.intents.find((each) => each.intentId === want.intentId);
    if (intent === undefined || intent.status === "claimed") return;
    void tick().then(() => {
      const details = document.getElementById(
        `intent-details-${want.intentId}`,
      );
      const row = document.querySelector<HTMLElement>(
        `tr[data-intent="${CSS.escape(want.intentId)}"]`,
      );
      const target =
        details?.querySelector<HTMLElement>(
          '[aria-label^="Resume in another worker"]',
        ) ?? row?.querySelector<HTMLElement>(".row-menu");
      if (target === null || target === undefined) return;
      target.focus();
      if (app.stopFocus === want) app.stopFocus = null;
    });
  });

  /**
   * An intent opened from Overview's Recent intent changes (slice 5b): once its row is
   * drawn, it is scrolled to and its question button focused — never the page.
   */
  $effect(() => {
    const want = app.intentShown;
    if (want === null) return;
    if (Date.now() - want.at > ATTEMPT_FOCUS_MS) {
      app.intentShown = null;
      return;
    }
    // All intents (fix 1, L6): the first row once the list is read, else the heading.
    if (want.intentId === "") {
      if (app.intentsState !== "ready" && app.intents.length === 0) return;
      void tick().then(() => {
        const first = document.querySelector<HTMLElement>(
          "tr[data-intent] button.expand",
        );
        (first ?? document.getElementById("intents-heading"))?.focus();
        if (app.intentShown === want) app.intentShown = null;
      });
      return;
    }
    if (!app.intents.some((each) => each.intentId === want.intentId)) return;
    void tick().then(() => {
      const row = document.querySelector<HTMLElement>(
        `tr[data-intent="${CSS.escape(want.intentId)}"]`,
      );
      const button = row?.querySelector<HTMLElement>("button.expand");
      if (button === null || button === undefined) return;
      row?.scrollIntoView?.({ block: "start" });
      button.focus();
      if (want.observationId !== undefined) {
        showObservation(want, want.observationId);
        return;
      }
      if (want.attemptId !== undefined) {
        showAttempt(want, want.attemptId);
        return;
      }
      if (app.intentShown === want) app.intentShown = null;
    });
  });

  /**
   * An asset's observation link (goal port G2, G1 review N3): once the intent's details have
   * read its observations, the observation is scrolled to and takes focus. Its details read
   * after the row is drawn, so this looks again each frame until it is there or the request
   * is older than {@link ATTEMPT_FOCUS_MS}.
   */
  const showObservation = (
    want: NonNullable<typeof app.intentShown>,
    observationId: string,
  ): void => {
    if (app.intentShown !== want) return;
    if (Date.now() - want.at > ATTEMPT_FOCUS_MS) {
      app.intentShown = null;
      return;
    }
    const item = document.getElementById(`observation-${observationId}`);
    if (item === null) {
      requestAnimationFrame(() => {
        showObservation(want, observationId);
      });
      return;
    }
    item.scrollIntoView?.({ block: "center" });
    item.focus();
    app.intentShown = null;
  };

  /**
   * An attempt from Agent sessions' worker row (bug-forge 7): once the intent's details are
   * drawn, its attempt card is scrolled to the middle and takes focus. Looked for each frame,
   * like {@link showObservation}, until it is there or the request is too old.
   */
  const showAttempt = (
    want: NonNullable<typeof app.intentShown>,
    attemptId: string,
  ): void => {
    if (app.intentShown !== want) return;
    if (Date.now() - want.at > ATTEMPT_FOCUS_MS) {
      app.intentShown = null;
      return;
    }
    const card = document.querySelector<HTMLElement>(
      `li.attempt[data-attempt="${CSS.escape(attemptId)}"]`,
    );
    if (card === null) {
      requestAnimationFrame(() => {
        showAttempt(want, attemptId);
      });
      return;
    }
    card.scrollIntoView?.({ block: "center" });
    card.focus();
    app.intentShown = null;
  };

  /** What a row action does (H4e): approve and reopen move it; the rest open a dialog. */
  const act = async (intent: IntentView, action: IntentAction) => {
    switch (action) {
      case "approve":
        return move(intent.intentId, "approve");
      case "reopen":
        return move(intent.intentId, "reopen");
      case "run":
        app.chooseRun(intent.intentId);
        return;
      case "resume": {
        const from = resumableAttempt(intent);
        if (from !== undefined)
          app.openIntentDialog({
            kind: "resume",
            intentId: intent.intentId,
            attemptId: from.attemptId,
          });
        return;
      }
      case "reject":
        app.openIntentDialog({ kind: "reject", intentId: intent.intentId });
        return;
      case "suggest":
        app.openIntentDialog({ kind: "suggest", intentId: intent.intentId });
        return;
      case "open_worker":
        app.intentExpanded = intent.intentId;
        if (intent.claimedByAttemptId !== null)
          void app.loadTranscript(app.viewTargetId, intent.claimedByAttemptId);
        return;
      case "stop":
        if (intent.claimedByAttemptId !== null)
          app.openIntentDialog({
            kind: "stop",
            intentId: intent.intentId,
            attemptId: intent.claimedByAttemptId,
          });
        return;
    }
  };

  let goal = $derived(app.openGoalView);
  /** The rows the filter and the search leave, in the server's order. */
  let shown = $derived(
    app.intents.filter((intent) => {
      if (
        app.intentStatusFilter !== "all" &&
        intent.status !== app.intentStatusFilter
      )
        return false;
      const query = app.intentSearch.trim().toLowerCase();
      if (query === "") return true;
      return (
        intent.question.toLowerCase().includes(query) ||
        (intent.addressesDimension ?? "").toLowerCase().includes(query)
      );
    }),
  );
  // Open, running or paused: a paused goal takes new intents too (bug-forge 5).
  let goalActive = $derived(goal !== undefined && goalIsOpen(goal.status));
  /** The dimensions the open goal's observations left untested, flattened for a `<select>`. */
  let dimensionChoices = $derived(
    app.goalObservations.flatMap((observation) =>
      observation.untestedDimensions.map((dimension) => ({
        address: dimension.address,
        text: dimension.text,
        claim: observation.testedClaim,
      })),
    ),
  );
</script>

<section aria-labelledby="intents-heading" class="intents">
  <div class="head">
    <h2 id="intents-heading" tabindex="-1">Intents</h2>
    <!-- No add button here: the page header's New intent opens this list's form. -->
  </div>

  {#if app.intentFormOpen}
    <form
      class="add"
      onsubmit={(event) => {
        event.preventDefault();
        void app.createIntent();
      }}
    >
      <div class="field">
        <label for="intent-question">Question</label>
        <textarea
          id="intent-question"
          rows="3"
          placeholder="What could a bounded test find out?"
          bind:value={app.intentQuestion}
          disabled={app.intentCreating}></textarea>
      </div>

      <fieldset disabled={app.intentCreating}>
        <legend>Anchor it to evidence (optional)</legend>
        {#if app.goalObservationsState === "loading"}
          <p class="hint" role="status">Reading this goal's observations…</p>
        {:else if app.goalObservationsState === "failed"}
          <p class="hint">
            This goal's observations could not be read, so none can be offered
            as anchors. The intent can still be added as a new top-level
            direction.
          </p>
        {:else if app.goalObservations.length === 0}
          <p class="hint">
            Nothing has been recorded under this goal yet, so a new intent is a
            new top-level direction: it is not a follow-up to anything.
          </p>
        {:else}
          <p class="hint">
            Leave all of these unticked for a new top-level direction. An anchor
            must be a recorded observation from this goal, never another intent.
          </p>
          <ul class="choices">
            {#each app.goalObservations as observation (observation.observationId)}
              <li>
                <label class="choice">
                  <input
                    type="checkbox"
                    checked={app.intentAnchors.includes(
                      observation.observationId,
                    )}
                    onchange={() => app.toggleAnchor(observation.observationId)}
                  />
                  <span>
                    <span class="claim">{observation.testedClaim}</span>
                    <span class="meta">
                      {observation.outcome} ·
                      <span class="mono">{observation.observationId}</span>
                    </span>
                  </span>
                </label>
              </li>
            {/each}
          </ul>
        {/if}
      </fieldset>

      {#if dimensionChoices.length > 0}
        <div class="field">
          <label for="intent-dimension"
            >The untested dimension it answers (optional)</label
          >
          <select
            id="intent-dimension"
            bind:value={app.intentDimension}
            disabled={app.intentCreating}
          >
            <option value="">None in particular</option>
            {#each dimensionChoices as choice (choice.address)}
              <option value={choice.address}>{choice.text}</option>
            {/each}
          </select>
          <p class="hint">
            Naming one marks that dimension as scheduled, so a later reader can
            tell "nobody has looked" from "work is out for this".
          </p>
        </div>
      {/if}

      {#if app.intentCreateDetail !== ""}
        <p class="error" role="alert">{app.intentCreateDetail}</p>
      {/if}

      <div class="actions">
        <Button
          variant="quiet"
          disabled={app.intentCreating}
          onclick={() => app.cancelIntentForm()}
        >
          Cancel
        </Button>
        <Button variant="primary" type="submit" loading={app.intentCreating}>
          {app.intentCreating ? "Adding…" : "Add intent"}
        </Button>
      </div>
    </form>
  {/if}

  {#if app.intentsState === "failed"}
    <p class="error" role="alert">{app.intentsDetail}</p>
  {:else if app.intents.length === 0}
    <p class="hint" role="status">
      {#if app.intentsState === "loading" || app.intentsState === "idle"}
        Reading this goal's intents…
      {:else if goal !== undefined && goalNeverStarted(goal)}
        No intents yet. An intent is a specific question to investigate under
        this goal; add one, and it can run once you start the goal.
      {:else if goal !== undefined && goal.status === "paused"}
        No intents yet. An intent is a specific question to investigate under
        this goal; add one, and it can run once you resume the goal.
      {:else if goalActive}
        No intents yet. An intent is a specific question to investigate under
        this goal; add one, then run it.
      {:else}
        This goal has no intents.
      {/if}
    </p>
  {:else}
    <div class="filters">
      <label class="search">
        <span class="sr-only">Search intents</span>
        <input
          type="search"
          placeholder="Search intents"
          bind:value={app.intentSearch}
        />
      </label>
      <label class="status-filter">
        Status:
        <select bind:value={app.intentStatusFilter}>
          <option value="all">All statuses</option>
          {#each INTENT_STATUS_FILTER as status (status)}
            <option value={status}>{intentStatusLabel(status)}</option>
          {/each}
        </select>
      </label>
    </div>

    <table class="table">
      <thead>
        <tr>
          <th scope="col">Intent</th>
          <th scope="col">Status</th>
          <th scope="col" class="num">Attempts</th>
          <th scope="col"><span class="sr-only">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        {#each shown as intent (intent.intentId)}
          {@const open = app.intentExpanded === intent.intentId}
          {@const resumable = resumableAttempt(intent)}
          {@const actions = intentActions(
            intent.status,
            goal?.status === "running",
            goal !== undefined &&
              (goal.status === "running" || goal.status === "paused"),
            resumable !== undefined,
          )}
          <tr
            class={[
              "row",
              open && "open",
              app.runIntentId === intent.intentId && "aimed",
            ]}
            data-intent={intent.intentId}
          >
            <td class="intent">
              <button
                type="button"
                class="expand"
                aria-expanded={open}
                aria-controls="intent-details-{intent.intentId}"
                onclick={() =>
                  (app.intentExpanded = open ? "" : intent.intentId)}
              >
                <span class="question mono">{intent.question}</span>
                <span class="anchor">
                  {intent.anchoredTo.length === 0
                    ? "top-level direction"
                    : `anchored to ${intent.anchoredTo.join(", ")}`}{intent.addressesDimension ===
                  null
                    ? ""
                    : ` · ${intent.addressesDimension}`}
                </span>
              </button>
            </td>
            <td>
              <span class={["chip", intent.status]}>
                {#if intent.status === "claimed"}<span
                    class="pulse"
                    aria-hidden="true"
                  ></span>{/if}
                {#if intentOutcomeGlyph(intent.status) !== ""}<span
                    class="glyph"
                    aria-hidden="true">{intentOutcomeGlyph(intent.status)}</span
                  >{/if}
                {intentStatusLabel(intent.status)}
              </span>
              {#if intent.status === "claimed" && startedAutomatically(intent)}
                <!-- The goal loop started it (slice 6c, automatic dispatch). -->
                <span class="auto">started automatically</span>
              {/if}
              {#if intent.status === "open" && intent.waiting !== undefined}
                <!-- Plan automatically would start it; a cap holds it (goal port D1). -->
                <span class="auto waiting">
                  waiting: {intent.waiting === "target_at_capacity"
                    ? "target at capacity"
                    : "goal at capacity"}
                </span>
              {/if}
              {#if intent.status === "open" && intent.pausedForYou === true}
                <!-- Stopped or paused by its chain: Plan automatically leaves it to the
                     operator (goal port G1, D1 review L3). -->
                <span class="auto paused"
                  >paused — Run this intent to start it</span
                >
              {/if}
            </td>
            <td class="num">{intent.attempts}</td>
            <td class="actions-cell">
              {#if actions.length > 0}
                <MenuButton
                  label="Intent actions"
                  title={`Intent actions: ${intent.question}`}
                  triggerClass="row-menu"
                  align="end"
                  width={220}
                  items={actions.map((action) => ({
                    id: action,
                    label: intentActionLabel(
                      action,
                      resumeWorkerIndex(intent, resumable),
                    ),
                  }))}
                  onpick={(id) => void act(intent, id as IntentAction)}
                >
                  {#snippet trigger()}
                    <IconEllipsis width="15" height="15" />
                  {/snippet}
                </MenuButton>
              {/if}
            </td>
          </tr>
          {#if open}
            <tr class="details-row">
              <td colspan="4">
                <IntentDetails
                  {app}
                  {intent}
                  id="intent-details-{intent.intentId}"
                />
              </td>
            </tr>
          {/if}
          {#if app.intentMoveDetailId === intent.intentId && app.intentMoveDetail !== ""}
            <tr>
              <td colspan="4">
                <p class="error" role="alert">{app.intentMoveDetail}</p>
              </td>
            </tr>
          {/if}
        {/each}
      </tbody>
    </table>
    {#if shown.length === 0}
      <p class="hint" role="status">No intent matches this filter.</p>
    {/if}
  {/if}

  <IntentDialogs {app} />
</section>

<style>
  .intents {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  h2 {
    margin: 0;
    font: 600 11px/var(--lh-compact) var(--font-sans);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-faint);
  }
  p {
    margin: 0;
    font-size: 13px;
    line-height: var(--lh-base);
  }
  .hint {
    font-size: 12px;
    line-height: var(--lh-compact);
    color: var(--text-muted);
  }
  .error {
    color: var(--state-fg-danger);
    font-size: 12px;
    line-height: var(--lh-compact);
    /* The store's sentences are long and written to be read whole. */
    overflow-wrap: anywhere;
  }
  .mono {
    font-family: var(--font-mono);
    font-size: 11px;
    overflow-wrap: anywhere;
  }

  .add {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 14px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  label[for],
  legend {
    padding: 0;
    font: 530 13px/var(--lh-compact) var(--font-sans);
  }
  textarea,
  select {
    width: 100%;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 16px/24px var(--font-sans);
  }
  textarea {
    resize: vertical;
  }
  select {
    min-height: 44px;
  }
  textarea:disabled,
  select:disabled {
    opacity: 0.55;
  }
  fieldset {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
  }
  .choices {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
    max-height: 260px;
    overflow-y: auto;
  }
  .choice {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    min-height: 44px;
    padding: 8px 12px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-base);
    cursor: pointer;
  }
  .choice:has(input:checked) {
    border-color: var(--border-focus);
  }
  .choice input {
    margin-top: 3px;
  }
  .choice > span {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .claim {
    font-size: 13px;
    overflow-wrap: anywhere;
  }
  .meta {
    font-size: 11px;
    color: var(--text-faint);
  }
  .actions {
    display: flex;
    gap: 8px;
  }

  .filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }
  .search input {
    min-height: 36px;
    min-width: 240px;
    padding: 6px 10px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
  }
  .status-filter {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--text-muted);
  }
  .status-filter select {
    width: auto;
    min-height: 36px;
    padding: 4px 8px;
    font-size: 13px;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }

  /* H4: the table is what you scan — the intent, its status, its attempts. */
  .table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  thead th {
    padding: 6px 10px;
    border-bottom: 1px solid var(--border-base);
    text-align: left;
    font: 600 11px/var(--lh-compact) var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-faint);
  }
  td {
    padding: 6px 10px;
    border-bottom: 1px solid var(--border-base);
    vertical-align: top;
  }
  .num {
    text-align: right;
    width: 80px;
    font-variant-numeric: tabular-nums;
  }
  .actions-cell {
    width: 44px;
    text-align: right;
  }
  tr.row.open > td {
    background: var(--bg-layer-01);
    border-bottom-color: transparent;
  }
  tr.row.aimed > td:first-child {
    box-shadow: inset 3px 0 0 var(--border-focus);
  }
  .details-row > td {
    padding: 0 10px 14px;
    background: var(--bg-layer-01);
  }
  .expand {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    width: 100%;
    padding: 4px 0;
    border: 0;
    background: none;
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  .expand:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
  }
  .question {
    font-size: 12px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .anchor {
    font-size: 11px;
    color: var(--text-faint);
    overflow-wrap: anywhere;
  }
  :global(.row-menu) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 32px;
    min-height: 32px;
    border: 1px solid transparent;
    border-radius: var(--radius-md);
    background: none;
    color: var(--text-muted);
    cursor: pointer;
  }
  :global(.row-menu:hover),
  :global(.row-menu[aria-expanded="true"]) {
    border-color: var(--border-base);
    background: var(--bg-layer-02);
  }

  /*
    The word carries the meaning and the tint reinforces it: claimed is info (with a
    pulsing dot while its chain runs), a positive outcome is success, a negative is
    neutral (a negative is not "safe", and not a fault either), inconclusive is a warning.
    Rejected and planner-closed are decisions, not results, and stay neutral.
  */
  .auto {
    display: block;
    margin-top: 2px;
    font-size: 12px;
    color: var(--text-muted);
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: none;
    padding: 1px 8px;
    border: 1px solid var(--border-base);
    border-radius: 99px;
    font: 530 11px/var(--lh-compact) var(--font-sans);
    white-space: nowrap;
  }
  .glyph {
    font-weight: 700;
  }
  .pulse {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    animation: pulse 1.6s ease-in-out infinite;
  }
  @keyframes pulse {
    50% {
      opacity: 0.3;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .pulse {
      animation: none;
    }
  }
  .claimed {
    border-color: var(--state-border-info);
    background: var(--state-bg-info);
    color: var(--state-fg-info);
  }
  .completed_positive {
    border-color: var(--state-border-success);
    background: var(--state-bg-success);
    color: var(--state-fg-success);
  }
  .completed_inconclusive {
    border-color: var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
  }
  .completed_negative,
  .rejected,
  .closed_by_planner,
  .proposed {
    background: var(--bg-layer-02);
    color: var(--text-muted);
  }
</style>
