<script lang="ts">
  /**
   * The open goal's intents, as A9 H4–H4g draw them (bug-forge C1): a toolbar — search, the
   * status filter as a dropdown, New intent at its right — a table kept to what is scanned
   * (the question in mono with its anchor and dimension, the status with its mark, the
   * attempt count, one ⋯ actions menu per row), and a footer with the range and Rows per
   * page. A row's chevron opens its details under it ({@link IntentDetails}).
   *
   * **An intent is a direction, not a job.** Running it starts an *attempt*; the attempt is
   * where the harness, the model and the outcome are recorded, and its conversation is the
   * attempt transcript page (`/t/<target>/attempts/<attempt>`), never drawn inline here.
   *
   * **The row menu lists only what the intent is eligible for** ({@link intentActions}):
   * Approve, Reject… and Suggest a worker… on a proposed one; Run this intent (or Resume with
   * Worker N…), Suggest a worker… and Reject… on an open one; Open worker and Stop worker… on
   * a claimed one; Reopen on a settled one. "Run this intent" opens the Run dialog
   * ({@link RunDialog}), where the operator confirms the harness, model and thinking.
   *
   * **Approve and Reopen** (goal-loop slice 4a) take the item they were picked from away with
   * the status that offered it, so focus goes back to the row's menu, never the page.
   */
  import { tick, untrack } from "svelte";

  import {
    goalIsOpen,
    goalNeverStarted,
    type IntentStatus,
    type IntentView,
  } from "@bit/contracts";

  import Button from "./Button.svelte";
  import IntentDetails from "./IntentDetails.svelte";
  import IntentDialogs from "./IntentDialogs.svelte";
  import IntentStatusMark from "./IntentStatusMark.svelte";
  import MenuButton, { type MenuItem } from "./MenuButton.svelte";
  import {
    INTENT_STATUS_FILTER,
    anchorShort,
    dimensionShort,
    intentActionLabel,
    intentFilterLabel,
    intentActions,
    pageOf,
    resumableAttempt,
    resumeWorkerIndex,
    startedAutomatically,
    hasUnknownOutcome,
    withReason,
    intentKindAside,
    intentKindChip,
    sideQuestMark,
    intentKindStatusLabel,
    parkedRowWords,
    PARKED_NO_START,
    intentNotConfirmed,
    type IntentAction,
  } from "../goalFormat";
  import {
    IconAngleDown,
    IconAngleLeft,
    IconAngleRight,
    IconCheck,
    IconClose,
    IconEllipsisH,
    IconExternal,
    IconFilter,
    IconPlay,
    IconPlus,
    IconRobot,
    IconSearch,
    IconStop,
    IconUndo,
  } from "../icons";
  import { applyPlace } from "../place";
  import { reportRowWords, reviewFailedRowWords } from "../reportsText";
  import { ATTEMPT_FOCUS_MS, type App } from "../app.svelte";

  let { app }: { app: App } = $props();

  /** The page sizes the footer offers (H4). */
  const PAGE_SIZES = [25, 50, 100] as const;
  let pageSize = $state<number>(25);
  let page = $state(0);

  /** Approve or Reopen, then focus back on the row's menu (M1). */
  const move = async (
    intentId: string,
    kind: "approve" | "reopen",
  ): Promise<void> => {
    await app.moveIntent(intentId, kind);
    await tick();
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
   * once the list shows the intent no longer claimed, focus goes to the stopped attempt's
   * ⋯ menu when its details are open — the menu that now offers Resume in another worker…
   * (H4g) — else to its row's menu; never the page.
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
        details?.querySelector<HTMLElement>("li.attempt .attempt-menu") ??
        row?.querySelector<HTMLElement>(".row-menu");
      if (target === null || target === undefined) return;
      target.focus();
      if (app.stopFocus === want) app.stopFocus = null;
    });
  });

  /**
   * An intent opened from elsewhere — Overview's Recent intent changes (slice 5b), an asset's
   * observation link, Agent sessions' worker row (bug-forge 7): the page that holds its row
   * is shown, the row scrolled to and its question button focused — never the page.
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
    untrack(() => {
      // Its row must be on the page: a filter that hides it is lifted, and the page moves.
      if (!filtered.some((each) => each.intentId === want.intentId)) {
        app.intentStatusFilter = "all";
        app.intentSearch = "";
      }
    });
    const at = untrack(() =>
      filtered.findIndex((each) => each.intentId === want.intentId),
    );
    if (at >= 0) page = Math.floor(at / pageSize);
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
   * read its observations, the observation is scrolled to and takes focus.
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
   * drawn, its attempt row is scrolled to the middle and takes focus.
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
        // Its running attempt's transcript page: the worker's conversation, read-only.
        if (intent.claimedByAttemptId !== null)
          void applyPlace(app, {
            kind: "attempt",
            targetId: app.viewTargetId,
            attemptId: intent.claimedByAttemptId,
            goalId: app.openGoalId,
            intentId: intent.intentId,
          });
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
  let filtered = $derived(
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
        intent.nodes.some((path) => path.toLowerCase().includes(query)) ||
        (intent.addressesDimension ?? "").toLowerCase().includes(query) ||
        (intent.addressesDimension === null
          ? false
          : dimensionWords(intent.addressesDimension)
              .toLowerCase()
              .includes(query))
      );
    }),
  );
  let paged = $derived(pageOf(filtered, page, pageSize));
  // Open, running or paused: a paused goal takes new intents too (bug-forge 5).
  let goalActive = $derived(goal !== undefined && goalIsOpen(goal.status));
  /** The dimensions the open goal's observations left untested, flattened for a `<select>`. */
  let dimensionChoices = $derived(
    app.goalObservations.flatMap((observation) =>
      observation.untestedDimensions.map((dimension) => ({
        address: dimension.address,
        text: dimension.text,
        about: dimension.about,
        claim: observation.testedClaim,
      })),
    ),
  );

  /** Whether startup recovery reconciled this intent's newest attempt (M1). */
  const reconciled = (intent: IntentView): boolean => {
    const newest = intent.attemptList.at(-1)?.attemptId;
    return (
      newest !== undefined &&
      app.liveRecoveries.some((recovery) => recovery.attemptId === newest)
    );
  };

  /**
   * A dimension an intent addresses, in the worker's words (bug-forge C1 fix 1, L5): the
   * goal's observations name each untested dimension's sentence by its address, as the
   * briefing does. Until they are read — or for one not found — its short address.
   */
  const dimensionWords = (address: string): string =>
    dimensionChoices.find((choice) => choice.address === address)?.text ??
    dimensionShort(address);

  /** The node a dimension is about (fun, R1-L7), or `undefined` for a plain sentence. */
  const dimensionAbout = (address: string): string | undefined =>
    dimensionChoices.find((choice) => choice.address === address)?.about;
  $effect(() => {
    const goalId = app.openGoalId;
    if (goalId === "" || app.goalObservationsState !== "idle") return;
    if (!app.intents.some((intent) => intent.addressesDimension !== null))
      return;
    untrack(() => void app.loadGoalObservations(goalId));
  });

  /** The status filter's entries (H4): All statuses, a rule, then every status. */
  let filterItems = $derived<readonly MenuItem[]>([
    {
      id: "all",
      label: "All statuses",
      current: app.intentStatusFilter === "all",
      separator: true,
    },
    ...INTENT_STATUS_FILTER.map((status) => ({
      id: status,
      label: intentFilterLabel(status),
      current: app.intentStatusFilter === status,
    })),
  ]);
  let filterLabel = $derived(
    app.intentStatusFilter === "all"
      ? "All statuses"
      : intentFilterLabel(app.intentStatusFilter),
  );
</script>

<section aria-labelledby="intents-heading" class="intents">
  <h2 id="intents-heading" class="sr-only" tabindex="-1">Intents</h2>

  <div class="toolbar">
    <label class="search">
      <IconSearch width="13" height="13" aria-hidden="true" />
      <span class="sr-only">Search intents</span>
      <input
        type="search"
        placeholder="Search intents"
        bind:value={app.intentSearch}
        oninput={() => (page = 0)}
      />
    </label>
    <MenuButton
      label="Filter by status"
      title="Filter by status"
      triggerClass="status-filter"
      width={240}
      items={filterItems}
      onpick={(id) => {
        app.intentStatusFilter = id === "all" ? "all" : (id as IntentStatus);
        page = 0;
      }}
    >
      {#snippet trigger()}
        <IconFilter width="11" height="11" aria-hidden="true" />
        <span>Status:</span>
        <span class="filter-value">{filterLabel}</span>
        <IconAngleDown width="11" height="11" aria-hidden="true" />
      {/snippet}
      {#snippet icon(item)}
        {#if item.id !== "all"}
          <IntentStatusMark status={item.id as IntentStatus} label={false} />
        {/if}
      {/snippet}
    </MenuButton>
    <span class="grow"></span>
    {#if goalActive}
      <!-- Running and paused alike (bug-forge 5): an intent added while paused waits. -->
      <Button variant="primary" size="sm" onclick={() => app.openIntentForm()}>
        <IconPlus width="12" height="12" />
        New intent
      </Button>
    {/if}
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

      <div class="field">
        <label for="intent-nodes">Surface nodes it is about</label>
        <textarea
          id="intent-nodes"
          class="mono"
          rows="2"
          placeholder="One path a line, e.g. shop.test:8080 or GET shop.test:8080/api/orders/&#123;id&#125;"
          bind:value={app.intentNodes}
          disabled={app.intentCreating}></textarea>
        <p class="hint">
          At least one node of the target's surface tree, by its path; a host is
          a node. Leave it empty only while the tree has no node yet.
        </p>
      </div>

      <fieldset disabled={app.intentCreating}>
        <legend>Anchor it to evidence (optional)</legend>
        {#if app.goalObservationsState === "loading"}
          <p class="hint" role="status">Reading this goal's observations…</p>
        {:else if app.goalObservationsState === "failed"}
          <p class="hint">
            This goal's observations could not be read. The intent can still be
            added as a new top-level direction.
          </p>
        {:else if app.goalObservations.length === 0}
          <p class="hint">Nothing recorded under this goal yet.</p>
        {:else}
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
                      {withReason(
                        observation.outcome,
                        observation.inconclusiveReason,
                      )} ·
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
              <option value={choice.address}
                >{choice.about === undefined
                  ? choice.text
                  : `${choice.text} — about ${choice.about}`}</option
              >
            {/each}
          </select>
        </div>
      {/if}

      {#if app.intentCreateDetail !== ""}
        <p class="error" role="alert">{app.intentCreateDetail}</p>
      {/if}

      <div class="form-actions">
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

  {#if app.runFallback !== null}
    <!-- A run whose suggested harness could not be used (the run strip said this until
         bug-forge C2): the run went ahead on the default, and why. -->
    <p class="fallback" role="status">
      The intent suggested <strong>{app.runFallback.requested}</strong>, which
      could not be used ({app.runFallback.reason}). The run is on
      <strong>{app.runFallback.ranOn}</strong> instead.
    </p>
  {/if}

  {#if app.intentsState === "failed"}
    <p class="error" role="alert">{app.intentsDetail}</p>
  {:else if app.intents.length === 0}
    <p class="hint empty" role="status">
      {#if app.intentsState === "loading" || app.intentsState === "idle"}
        Reading this goal's intents…
      {:else if goal !== undefined && goalNeverStarted(goal)}
        No intents yet. Add one; it runs once you start the goal.
      {:else if goal !== undefined && goal.status === "paused"}
        No intents yet. Add one; it runs once you resume the goal.
      {:else if goalActive}
        No intents yet.
      {:else}
        This goal has no intents.
      {/if}
    </p>
  {:else}
    <div class="scroller">
      <table class="table">
        <colgroup>
          <col />
          <col class="col-status" />
          <col class="col-attempts" />
          <col class="col-actions" />
        </colgroup>
        <thead>
          <tr>
            <th scope="col">Intent</th>
            <th scope="col">Status</th>
            <th scope="col">Attempts</th>
            <th scope="col"><span class="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {#each paged.rows as intent (intent.intentId)}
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
                  <span class="chevron" aria-hidden="true"
                    ><IconAngleRight width="11" height="11" /></span
                  >
                  <span class="text">
                    <span class="question mono" title={intent.question}
                      >{intent.question}</span
                    >
                    <span class="anchor">
                      <!-- Two parts side by side (ST2 review 1, L4): what the line says of
                           the intent, cut by an ellipsis where it does not fit, and the
                           first node it names in a slot of its own that the cut never
                           takes. As the last words of one cut line it was never visible at
                           768 px. -->
                      <span class="anchor-words">
                        <!-- Its kind at a glance (findings loop F5, A9b K1): a word chip on
                           the second line; an exploration intent, the default, has none. -->
                        {#if intentKindChip(intent) !== undefined}<span
                            class="kind-chip"
                            data-kind={intent.kind}
                            >{intentKindChip(intent)}</span
                          >{" "}{/if}<!-- A side-quest (findings loop F8b): "by the planner ·
                           side-quest", its why on hover. -->{#if sideQuestMark(intent) !== undefined}<span
                            class="kind-chip side-quest-chip"
                            data-side-quest
                            title={`Proposed by the planner as outside this goal's objective: ${sideQuestMark(intent)?.why ?? ""}`}
                            >side-quest</span
                          >{" "}{/if}<!-- A lead a finding intent took up comes first: at tablet
                           width the line is cut, and this must not be what is lost. -->{#if (intent.usedBy ?? []).length > 0}<span
                            class="used-by mono"
                            data-used-by
                            title={`A finding intent builds on it: ${(intent.usedBy ?? []).join(", ")}`}
                            >→ {(intent.usedBy ?? []).length === 1
                              ? "1 finding intent"
                              : `${String((intent.usedBy ?? []).length)} finding intents`}</span
                          >{" · "}{/if}{#if intent.kind === "finding"}built on {(
                            intent.linkedIntents ?? []
                          ).length === 1
                            ? "1 intent"
                            : `${String((intent.linkedIntents ?? []).length)} intents`}{:else if intent.kind === "fact_check" && intent.statement !== undefined}<span
                            title={intent.statement}>{intent.statement}</span
                          >{:else if intent.anchoredTo.length === 0}top-level
                          direction{:else}<span
                            class="mono"
                            title={intent.anchoredTo.join(", ")}
                            >{[
                              ...new Set(intent.anchoredTo.map(anchorShort)),
                            ].join(", ")}</span
                          >{/if}{#if intent.addressesDimension !== null}{@const about =
                            dimensionAbout(
                              intent.addressesDimension,
                            )}{" · "}<span
                            class="dimension"
                            title={intent.addressesDimension}
                            >{dimensionWords(intent.addressesDimension)}</span
                          >{#if about !== undefined}{" · about "}<span
                              class="dimension-about mono"
                              title={about}>{about}</span
                            >{/if}{/if}</span
                      >{#if intent.nodes.length > 0}<span
                          class="anchor-node mono"
                          data-intent-nodes
                          title={intent.nodes.join("\n")}
                          ><span class="node-first">{intent.nodes[0]}</span
                          >{#if intent.nodes.length > 1}<span class="node-more"
                              >{` +${String(intent.nodes.length - 1)}`}</span
                            >{/if}</span
                        >{/if}
                    </span>
                  </span>
                </button>
              </td>
              <td class="status-cell">
                <!-- In its kind's own words (findings loop F5, A9b K4): a finding intent
                     that did not confirm is "Not confirmed" with ∅, never "Negative". -->
                <IntentStatusMark
                  status={intent.status}
                  words={intentKindStatusLabel(intent)}
                  notConfirmed={intentNotConfirmed(intent)}
                  parked={intent.parked !== undefined}
                />
                {#if intent.parked !== undefined}
                  <!-- Its worker is parked on a report (findings loop F6c): what it
                       waits for. It wraps, as the kind's result does. -->
                  <span class="aside wraps" data-parked={intent.parked.with}
                    >{parkedRowWords(intent.parked, goal?.status)}</span
                  >
                {/if}
                {#if intentKindAside(intent) !== undefined}
                  <!-- How strong the result is: "markers absent · 2 workers". It wraps
                       rather than being cut (F5 review 1, N1): at 1280 px "precondition
                       unreachable · 1 worker" lost its worker count to the ellipsis. -->
                  <span
                    class="aside wraps"
                    data-kind-result
                    title={intentKindAside(intent)}
                    >{intentKindAside(intent)}</span
                  >
                {/if}
                {#if hasUnknownOutcome(intent)}
                  <!-- Its newest attempt's outcome is unknown (bug-forge C1 fix 1, M1):
                       an open intent that is not simply open. -->
                  <span class="aside warn">outcome unknown · last attempt</span>
                {:else if reconciled(intent)}
                  <span class="aside">reconciled after a restart</span>
                {/if}
                {#if (intent.triagePending ?? []).some((claim) => claim.status === "pending")}
                  <!-- A positive of it could not be checked (findings loop F4, A9b K1b):
                       it waits for you, and nothing else moves it. -->
                  <span class="aside warn" data-triage-pending
                    >triage pending · waiting for you</span
                  >
                {:else if (intent.triagePending ?? []).length > 0}
                  <span class="aside">waiting for the triager</span>
                {/if}
                {#if (intent.reportsWaiting ?? []).length > 0}
                  <!-- A report of it whose review failed (findings loop F6b-1, A9b K3c): it
                       waits for your Re-run, Accept or Return. -->
                  {@const failed = (intent.reportsWaiting ?? [])[0]}
                  <span class="aside warn" data-report-waiting
                    >{failed?.stage === "triage"
                      ? "triage failed"
                      : "review failed"}{failed === undefined
                      ? ""
                      : ` · ${reviewFailedRowWords(failed)}`} · waiting for you</span
                  >
                {:else if reportRowWords( intent.reports, intent.attemptList.some((attempt) => attempt.status === "running") ) !== undefined}
                  <!-- Where its newest report stands (findings loop F6b-2, A9b K3, K3b): a
                       quiet state, nothing asked of anyone. -->
                  <span class="aside" data-report-state
                    >{reportRowWords(
                      intent.reports,
                      intent.attemptList.some(
                        (attempt) => attempt.status === "running",
                      ),
                    )}</span
                  >
                {/if}
                {#if intent.status === "claimed" && startedAutomatically(intent)}
                  <span class="aside">started automatically</span>
                {/if}
                {#if intent.status === "open" && intent.waiting !== undefined}
                  <span class="aside">
                    waiting: {intent.waiting === "target_at_capacity"
                      ? "target at capacity"
                      : "goal at capacity"}
                  </span>
                {/if}
                {#if intent.status === "open" && intent.pausedForYou === true}
                  <span class="aside">paused — Run this intent to start it</span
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
                    width={240}
                    items={[
                      ...actions.map((action) => ({
                        id: action,
                        label: intentActionLabel(
                          action,
                          resumeWorkerIndex(intent, resumable),
                          intent.status,
                        ),
                      })),
                      // Parked (findings loop F6c §8): Run is shown, off, with why — a
                      // second worker would work the same claim twice.
                      ...(intent.parked !== undefined &&
                      goal?.status === "running"
                        ? [
                            {
                              id: "run",
                              label: intentActionLabel("run"),
                              disabled: true,
                              hint: PARKED_NO_START,
                              title: PARKED_NO_START,
                            },
                          ]
                        : []),
                    ]}
                    onpick={(id) => void act(intent, id as IntentAction)}
                  >
                    {#snippet trigger()}
                      <IconEllipsisH width="15" height="15" />
                    {/snippet}
                    {#snippet icon(item)}
                      {#if item.id === "approve"}<IconCheck
                          width="12"
                          height="12"
                        />{:else if item.id === "reject"}<IconClose
                          width="11"
                          height="11"
                        />{:else if item.id === "suggest"}<IconRobot
                          width="12"
                          height="12"
                        />{:else if item.id === "run" || item.id === "resume"}<IconPlay
                          width="10"
                          height="10"
                        />{:else if item.id === "open_worker"}<IconExternal
                          width="11"
                          height="11"
                        />{:else if item.id === "stop"}<IconStop
                          width="10"
                          height="10"
                        />{:else}<IconUndo width="11" height="11" />{/if}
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
      {#if filtered.length === 0}
        <p class="hint empty" role="status">No intent matches this filter.</p>
      {/if}
    </div>

    <div class="footer">
      <span class="range mono" role="status">{paged.range}</span>
      <span class="grow"></span>
      <span class="rows-label" id="intents-rows-label">Rows per page</span>
      <MenuButton
        label="Rows per page"
        triggerClass="page-size"
        align="end"
        width={96}
        items={PAGE_SIZES.map((size) => ({
          id: String(size),
          label: String(size),
          current: size === pageSize,
        }))}
        onpick={(id) => {
          pageSize = Number(id);
          page = 0;
        }}
      >
        {#snippet trigger()}
          <span>{pageSize}</span>
          <IconAngleDown width="10" height="10" aria-hidden="true" />
        {/snippet}
      </MenuButton>
      <nav class="pager" aria-label="Intent pages">
        <button
          type="button"
          class="page-step"
          aria-label="Previous page"
          disabled={paged.page === 0}
          onclick={() => (page = paged.page - 1)}
          ><IconAngleLeft width="12" height="12" /></button
        >
        {#each Array.from({ length: paged.pages }, (_, index) => index) as index (index)}
          <button
            type="button"
            class={["page-number", index === paged.page && "current"]}
            aria-current={index === paged.page ? "page" : undefined}
            aria-label="Page {index + 1}"
            onclick={() => (page = index)}>{index + 1}</button
          >
        {/each}
        <button
          type="button"
          class="page-step"
          aria-label="Next page"
          disabled={paged.page >= paged.pages - 1}
          onclick={() => (page = paged.page + 1)}
          ><IconAngleRight width="12" height="12" /></button
        >
      </nav>
    </div>
  {/if}

  <IntentDialogs {app} />
</section>

<style>
  .intents {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 14px;
    min-height: 0;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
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
  .empty {
    padding: 16px 12px;
  }
  .error {
    color: var(--state-fg-danger);
    font-size: 12px;
    line-height: var(--lh-compact);
    overflow-wrap: anywhere;
  }
  .fallback {
    margin: 0 0 8px;
    color: var(--text-muted);
    font-size: 12px;
    line-height: var(--lh-compact);
  }
  .mono {
    font-family: var(--font-mono);
  }
  .grow {
    flex: 1;
  }

  /* H4's toolbar: search 300px, the status dropdown, New intent at the right. */
  .toolbar {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .search {
    display: flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    width: 300px;
    height: 32px;
    padding: 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-layer-01);
    color: var(--icon-muted);
  }
  .search:focus-within {
    border-color: var(--border-focus);
  }
  .search input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: none;
    background: none;
    color: var(--text-base);
    font: 400 13px/16px var(--font-sans);
  }
  .search input::placeholder {
    color: var(--text-faint);
  }
  .toolbar :global(.status-filter) {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    height: 32px;
    padding: 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: none;
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .toolbar :global(.status-filter[aria-expanded="true"]) {
    border-color: var(--border-strong);
    background: var(--bg-layer-02);
  }
  .toolbar :global(.status-filter svg) {
    color: var(--icon-muted);
  }
  .filter-value {
    font-weight: 500;
  }

  /* The add form, between the toolbar and the table while it is open. */
  .add {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 14px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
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
    padding: 8px 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-base);
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
  }
  textarea {
    resize: vertical;
  }
  textarea:disabled,
  select:disabled {
    opacity: 0.55;
  }
  fieldset {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }
  .choices {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-height: 220px;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }
  .choice {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 8px 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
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
  .form-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  /* H4's table: grid columns 1fr · 200 · 72 (84 here) · 56, rows at least 58px. */
  /* The table scrolls under its header row; the footer stays at the tab's foot (H4). */
  .scroller {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  thead th {
    position: sticky;
    top: 0;
    z-index: 1;
    background: var(--bg-base);
  }
  .table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }
  .col-status {
    width: 200px;
  }
  /*
   * H4 draws this column 72px, which its uppercase header ("ATTEMPTS", about 58px at 11px
   * with the tracking) does not fit inside 12px padding each side: 84px keeps it whole
   * (bug-forge C1 fix 2, nit).
   */
  .col-attempts {
    width: 84px;
  }
  .col-actions {
    width: 56px;
  }
  thead th {
    height: 32px;
    padding: 0 12px;
    border-bottom: 1px solid var(--border-base);
    color: var(--text-faint);
    font: 500 11px/16px var(--font-sans);
    letter-spacing: 0.04em;
    text-align: left;
    text-transform: uppercase;
  }
  td {
    padding: 0;
    border-bottom: 1px solid var(--border-muted);
    vertical-align: middle;
  }
  tr.row > td {
    height: 58px;
  }
  /* Scrolled to, a row stops under the sticky header row rather than behind it. */
  tr.row {
    scroll-margin-top: 33px;
  }
  tr.row:hover > td,
  tr.row.open > td {
    background: var(--overlay-hover);
  }
  tr.row.aimed > td:first-child {
    box-shadow: inset 3px 0 0 var(--border-focus);
  }
  .expand {
    display: flex;
    gap: 8px;
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    padding: 9px 12px;
    border: 0;
    background: none;
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  .expand:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
    border-radius: 4px;
  }
  .chevron {
    display: inline-flex;
    flex: none;
    padding-top: 4px;
    color: var(--icon-faint);
    transition: transform 120ms ease;
  }
  .expand[aria-expanded="true"] .chevron {
    transform: rotate(90deg);
  }
  /* A container, so the second line can tell a narrow column from a wide one (L4). */
  .text {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    container-type: inline-size;
  }
  .question {
    overflow: hidden;
    color: var(--text-base);
    font: 400 13px/19px var(--font-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .anchor {
    display: flex;
    align-items: baseline;
    min-width: 0;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  /* What is said of the intent gives way first: it shrinks to nothing before the node does. */
  .anchor-words {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* The first node it names (ST2 review 1, L4): at most two thirds of the line, never
     shrunk away, and its "+N" outside the path's own ellipsis. */
  .anchor-node {
    display: flex;
    flex: 0 0 auto;
    max-width: 66%;
    min-width: 0;
  }
  .anchor-node::before {
    flex: none;
    margin: 0 0.45em;
    content: "·";
  }
  .node-first {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .node-more {
    flex: none;
    white-space: pre;
  }
  /*
   * A narrow column — 768 px with the rail open leaves about 90 px, a dozen characters —
   * holds no path beside the words. There the node takes lines of its own under them and
   * wraps, up to three, so a first path of some thirty-five characters is whole on screen
   * without a hover, and the row grows by those lines. A longer one ends in an ellipsis;
   * the expanded Nodes line has every path in full.
   */
  @container (max-width: 260px) {
    .anchor {
      flex-wrap: wrap;
    }
    .anchor-words {
      flex-basis: 100%;
    }
    .anchor-node {
      display: -webkit-box;
      flex-basis: 100%;
      max-width: 100%;
      overflow: hidden;
      overflow-wrap: anywhere;
      white-space: normal;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 3;
      line-clamp: 3;
    }
    .anchor-node::before {
      display: none;
    }
    .node-first,
    .node-more {
      display: inline;
      overflow: visible;
      white-space: normal;
    }
  }
  /* The kind as a word chip on the second line (A9b K1): quiet, and never colour alone. */
  .kind-chip {
    display: inline-block;
    margin-right: 2px;
    padding: 0 5px;
    border: 1px solid var(--border-base);
    border-radius: 4px;
    color: var(--text-muted);
    font: 500 10px/14px var(--font-sans);
    letter-spacing: 0.02em;
    vertical-align: 1px;
  }
  /* A side-quest's chip (findings loop F8b): dashed, as a proposal's status mark is. */
  .side-quest-chip {
    border-style: dashed;
  }
  .used-by {
    color: var(--text-muted);
  }
  .status-cell {
    padding: 0 12px;
  }
  .aside {
    display: block;
    margin-top: 2px;
    overflow: hidden;
    color: var(--text-faint);
    font: 400 11px/15px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .aside.warn {
    color: var(--state-fg-warning);
  }
  /* A result's strength is read whole: two lines fit the row's height. */
  .aside.wraps {
    overflow: visible;
    text-overflow: clip;
    white-space: normal;
  }
  .num {
    padding: 0 12px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-mono);
  }
  .actions-cell {
    padding: 0 8px 0 12px;
    text-align: right;
  }
  .details-row > td {
    padding: 0;
    background: var(--bg-deep);
  }
  :global(.row-menu) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    width: 30px;
    height: 30px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: none;
    color: var(--icon-muted);
    cursor: pointer;
  }
  :global(.row-menu:hover),
  :global(.row-menu[aria-expanded="true"]) {
    border-color: var(--border-strong);
    background: var(--bg-layer-02);
    color: var(--icon-base);
  }

  /* H4's footer: the range, Rows per page and the pager. */
  .footer {
    display: flex;
    flex: none;
    align-items: center;
    gap: 10px;
    padding-top: 12px;
    border-top: 1px solid var(--border-base);
  }
  .range {
    color: var(--text-faint);
    font-size: 11px;
  }
  .rows-label {
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .footer :global(.page-size) {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    height: 28px;
    padding: 0 8px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: none;
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .pager {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-left: 16px;
  }
  .pager button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 28px;
    height: 28px;
    padding: 0 6px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: none;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .pager button:disabled {
    color: var(--icon-faint);
    cursor: default;
  }
  .pager .current {
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
</style>
