<script lang="ts">
  /**
   * The open target's goals (A8): pinned first, then the rest, with search, a status filter
   * and pages; and the way to make one.
   *
   * **New goal starts from the target's goal defaults** — the split button's main action —
   * and its menu holds "Start from built-in defaults" (the main agent alone). Beside it,
   * Defaults opens Target settings › Goal defaults (A10 T1). There is no template row: the
   * defaults are a settings record, not a goal, so nothing that lists goals lists them.
   *
   * Each row: the goal's title (the goal itself, up to three lines), its intents by status
   * (only the non-zero ones), its status with the one generic "Needs your attention" line
   * under it (the server's derivation, never this page's), when it last moved, and the fixed
   * actions: View · Pause or Resume (one slot) · Pin · Archive · Delete. Archive and Delete
   * are drawn disabled so the row's layout is final (A8 G3).
   *
   * Three states are kept apart on purpose, because "no goals" is a fact and "not read yet"
   * and "could not read" are not: an empty-state sentence shown while the request is in
   * flight would tell the operator, falsely and for a moment, that their target has nothing
   * in it. And a filtered list that matches nothing says so with what it filtered by, so a
   * short list never reads as an empty target.
   */
  import {
    GOAL_CRITERION_MAX_CHARS,
    goalIsOpen,
    goalResumeWord,
    type GoalView,
  } from "@bit/contracts";
  import { tick, untrack } from "svelte";

  import Banner from "../components/Banner.svelte";
  import Button from "../components/Button.svelte";
  import MenuButton from "../components/MenuButton.svelte";
  import Modal from "../components/Modal.svelte";
  import PageFrame from "../components/PageFrame.svelte";
  import {
    IconAngleDown,
    IconAngleLeft,
    IconAngleRight,
    IconArchive,
    IconCheck,
    IconClose,
    IconEye,
    IconFilter,
    IconFlag,
    IconPause,
    IconPin,
    IconPlay,
    IconPlus,
    IconSearch,
    IconSliders,
    IconTrash,
    IconWarning,
  } from "../icons";
  import {
    ageText,
    attentionLine,
    goalDefinitionLine,
    goalListOrder,
    goalStatusLabel,
    unknownOutcomeLine,
  } from "../goalFormat";
  import { pathOf } from "../place";
  import { routedInApp } from "../placeLink";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  /** Only this target's rows, whatever else the store holds from an earlier visit. */
  let goals = $derived(app.goalsTargetId === app.viewTargetId ? app.goals : []);
  /**
   * A goal's attempts that startup recovery found still running in their harness, which this
   * server has not taken back (bug-forge C1 fix 1, M1): work nobody is supervising.
   */
  const unsupervised = (goalId: string): number =>
    app.liveRecoveries.filter(
      (recovery) =>
        recovery.goalId === goalId &&
        recovery.disposition === "still_running" &&
        recovery.status === "running",
    ).length;

  /** What the New goal dialog's footer says about the settings the goal will copy. */
  let defaults = $derived(
    app.goalSettings.defaultsTargetId === app.viewTargetId
      ? app.goalSettings.defaults
      : undefined,
  );
  $effect(() => {
    const target = app.viewTargetId;
    if (target === "") return;
    untrack(() => void app.goalSettings.loadDefaults(target));
  });

  /* ── Search, filter, pages: how this list is being looked at ─────────────── */

  type StatusFilter = GoalView["status"] | "attention";
  /** G2's multi-select, in its order: the five statuses, then Needs attention. */
  const FILTERS: readonly { id: StatusFilter; label: string }[] = [
    { id: "running", label: "Running" },
    { id: "paused", label: "Paused" },
    { id: "completed_met", label: "Completed · Met" },
    { id: "completed_not_met", label: "Completed · Not met" },
    { id: "ended", label: "Ended by operator" },
    { id: "attention", label: "Needs attention" },
  ];
  const PAGE_SIZES = [10, 25, 50, 100] as const;

  let query = $state("");
  let filters = $state<StatusFilter[]>([]);
  let filterOpen = $state(false);
  let page = $state(1);
  let pageSize = $state<number>(25);
  let search = $state<HTMLInputElement | undefined>(undefined);
  let filterButton = $state<HTMLButtonElement | undefined>(undefined);
  let filterRoot = $state<HTMLElement | undefined>(undefined);

  /** Needs attention matches any goal waiting on you, whatever its status (G2). */
  const matchesFilter = (goal: GoalView, filter: StatusFilter): boolean =>
    filter === "attention" ? goal.attention.needed : goal.status === filter;

  /** Any word of the search in the goal's title, as you type (G2). */
  const matchesQuery = (goal: GoalView): boolean => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const text = goal.title.toLowerCase();
    return words.length === 0 || words.some((word) => text.includes(word));
  };

  let filtering = $derived(query.trim() !== "" || filters.length > 0);
  let matching = $derived(
    goals.filter(
      (goal) =>
        matchesQuery(goal) &&
        (filters.length === 0 ||
          filters.some((filter) => matchesFilter(goal, filter))),
    ),
  );
  /** The list's order: see {@link goalListOrder}. */
  let ordered = $derived([...matching].sort(goalListOrder));
  let pages = $derived(Math.max(1, Math.ceil(ordered.length / pageSize)));
  let shown = $derived(ordered.slice((page - 1) * pageSize, page * pageSize));
  let pinnedShown = $derived(shown.filter((goal) => goal.pinned));
  let otherShown = $derived(shown.filter((goal) => !goal.pinned));
  let pinnedTotal = $derived(ordered.filter((goal) => goal.pinned).length);

  /** Changing what is matched starts again at page 1 (G2's note). */
  function setQuery(next: string): void {
    query = next;
    page = 1;
  }
  function toggleFilter(filter: StatusFilter): void {
    filters = filters.includes(filter)
      ? filters.filter((each) => each !== filter)
      : [...filters, filter];
    page = 1;
  }
  function clearFilters(): void {
    query = "";
    filters = [];
    page = 1;
  }

  let filterText = $derived(
    filters.length === 0
      ? "All statuses"
      : FILTERS.filter((each) => filters.includes(each.id))
          .map((each) => each.label)
          .join(", "),
  );

  const countOf = (filter: StatusFilter) =>
    goals.filter((goal) => matchesFilter(goal, filter)).length;

  /* ── Row facts ─────────────────────────────────────────────────────────── */

  const intentsLine = (goal: GoalView): string => {
    const parts = (
      [
        ["proposed", goal.intentStatus.proposed],
        ["open", goal.intentStatus.open],
        ["running", goal.intentStatus.claimed],
        [
          "completed",
          goal.intentStatus.completedPositive +
            goal.intentStatus.completedInconclusive +
            goal.intentStatus.completedNegative,
        ],
        // A proposal the operator declined is "declined", as its Intents tab row says (F8b
        // fix 2, RV2-N3); an open intent the operator stopped stays "rejected".
        ["declined", goal.proposalsDeclined ?? 0],
        [
          "rejected",
          goal.intentStatus.rejected - (goal.proposalsDeclined ?? 0),
        ],
      ] as const
    )
      .filter(([, count]) => count > 0)
      .map(([word, count]) => `${String(count)} ${word}`);
    return parts.length === 0 ? "No intents yet" : parts.join(" · ");
  };

  const updatedText = (at: number): string => ageText(at);

  /**
   * The row's Pause/Resume slot: Pause on running, Resume on paused — Start on a goal that
   * has never run (bug-forge 5) — disabled once over.
   */
  const pauseSlot = (goal: GoalView) =>
    goal.status === "paused"
      ? { label: goalResumeWord(goal), pause: false, disabled: false }
      : { label: "Pause", pause: true, disabled: goal.status !== "running" };

  /**
   * Runs a row action (Pause/Resume, Pin) and keeps keyboard focus with it.
   *
   * While a request is out the button is `aria-disabled` and presses are ignored — a native
   * `disabled` would drop focus to `<body>` the moment it applied. And the row may move when
   * the answer lands (a pin moves it to the other band, a pause re-sorts it), which also
   * takes focus with the old node; so focus goes back to that row's same action.
   */
  async function rowAction(
    goal: GoalView,
    action: "pause" | "pin",
    busy: boolean,
    run: () => Promise<void>,
  ): Promise<void> {
    if (busy) return;
    const before = document.activeElement;
    const hadFocus =
      before instanceof HTMLElement &&
      before.dataset["goalAction"] === action &&
      before.dataset["goalId"] === goal.goalId;
    await run();
    await tick();
    const now = document.activeElement;
    if (hadFocus || now === null || now === document.body) {
      document
        .querySelector<HTMLButtonElement>(
          `button[data-goal-action="${action}"][data-goal-id="${CSS.escape(goal.goalId)}"]`,
        )
        ?.focus();
    }
  }

  const placeOf = (goal: GoalView) => ({
    kind: "goal" as const,
    targetId: goal.targetId,
    goalId: goal.goalId,
    tab: "overview" as const,
  });

  function open(goal: GoalView, event: MouseEvent): void {
    if (!routedInApp(event)) return;
    event.preventDefault();
    app.openGoal(goal.goalId);
  }

  /** `/` focuses the search, as the board's hint says, unless the operator is typing. */
  function onWindowKey(event: KeyboardEvent): void {
    if (event.key !== "/" || event.defaultPrevented) return;
    const target = event.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLElement && target.isContentEditable)
    ) {
      return;
    }
    if (app.goalDialogOpen) return;
    event.preventDefault();
    search?.focus();
  }

  let first = $derived((page - 1) * pageSize + 1);
  let last = $derived(Math.min(page * pageSize, ordered.length));
</script>

<svelte:window
  onkeydown={onWindowKey}
  onpointerdown={(event) => {
    if (!filterOpen || filterRoot === undefined) return;
    if (event.target instanceof Node && filterRoot.contains(event.target))
      return;
    filterOpen = false;
  }}
/>

{#snippet row(goal: GoalView)}
  {@const title = goal.title}
  {@const href = pathOf(placeOf(goal))}
  {@const slot = pauseSlot(goal)}
  <tr class={["row", !goalIsOpen(goal.status) && "ended"]}>
    <td class="title-cell">
      <a
        class="title"
        id="goal-title-{goal.goalId}"
        {href}
        {title}
        onclick={(event) => open(goal, event)}>{title}</a
      >
      <!-- The goal's definition under its title (round goaldef): how it ends. -->
      <span class="definition" title={goalDefinitionLine(goal)}
        >{goalDefinitionLine(goal)}</span
      >
    </td>
    <td class="intents">{intentsLine(goal)}</td>
    <td class="status">
      <span class={["state", goal.status]}>
        {#if goal.status === "running"}
          <span class="dot" aria-hidden="true"></span>
        {:else if goal.status === "paused"}
          <IconPause width="10" height="10" />
        {:else if goal.status === "completed_met"}
          <IconCheck width="11" height="11" />
        {:else}
          <IconFlag width="11" height="11" />
        {/if}
        {goalStatusLabel(goal)}
      </span>
      {#if goal.attention.needed}
        <span class="attention">
          <IconWarning width="11" height="11" />
          {attentionLine(goal)}
        </span>
      {/if}
      {#if goal.unknownOutcomes > 0}
        <!-- Intents whose last attempt's outcome bit could not learn (bug-forge C1 fix 1, M1). -->
        <span class="attention unknown">
          <IconWarning width="11" height="11" />
          {unknownOutcomeLine(goal.unknownOutcomes)}
        </span>
      {/if}
      {#if unsupervised(goal.goalId) > 0}
        <span class="attention unknown">
          <IconWarning width="11" height="11" />
          {unsupervised(goal.goalId)} running unsupervised after a restart
        </span>
      {/if}
    </td>
    <td class={["updated", goal.attention.needed && "warn"]}>
      {updatedText(goal.updatedAt)}
    </td>
    <td class="row-actions">
      <a
        class="icon"
        {href}
        aria-label="View {title}"
        title="View goal"
        onclick={(event) => open(goal, event)}
      >
        <IconEye width="14" height="14" />
      </a>
      <button
        type="button"
        class="icon"
        aria-label="{slot.label} {title}"
        title={slot.disabled
          ? "This goal is over: there is nothing to pause"
          : `${slot.label} goal`}
        data-goal-action="pause"
        data-goal-id={goal.goalId}
        aria-disabled={slot.disabled || app.goalPausing.includes(goal.goalId)
          ? "true"
          : undefined}
        onclick={() =>
          void rowAction(
            goal,
            "pause",
            slot.disabled || app.goalPausing.includes(goal.goalId),
            () => app.pauseGoal(goal.goalId, slot.pause),
          )}
      >
        {#if slot.pause}
          <IconPause width="12" height="12" />
        {:else}
          <IconPlay width="12" height="12" />
        {/if}
      </button>
      <button
        type="button"
        class={["icon", goal.pinned && "pressed"]}
        aria-pressed={goal.pinned}
        aria-label="Pin"
        aria-describedby="goal-title-{goal.goalId}"
        title={goal.pinned ? "Pinned: press to unpin" : "Pin goal"}
        data-goal-action="pin"
        data-goal-id={goal.goalId}
        aria-disabled={app.goalPinning.includes(goal.goalId)
          ? "true"
          : undefined}
        onclick={() =>
          void rowAction(
            goal,
            "pin",
            app.goalPinning.includes(goal.goalId),
            () => app.pinGoal(goal.goalId, !goal.pinned),
          )}
      >
        <IconPin width="13" height="13" />
      </button>
      <!--
        Shown so the row's layout is final (A8 G3), and focusable: `aria-disabled` keeps
        them in the tab order, where the reason is read as their description.
      -->
      <button
        type="button"
        class="icon"
        aria-label="Archive {title}"
        aria-disabled="true"
        aria-describedby="goals-not-available"
        title="Archive goal · not available yet"
      >
        <IconArchive width="13" height="13" />
      </button>
      <button
        type="button"
        class="icon"
        aria-label="Delete {title}"
        aria-disabled="true"
        aria-describedby="goals-not-available"
        title="Delete goal · not available yet"
      >
        <IconTrash width="13" height="13" />
      </button>
    </td>
  </tr>
{/snippet}

<!-- The description of the row's disabled Archive and Delete. -->
<span id="goals-not-available" class="visually-hidden">Not available yet</span>

<PageFrame
  title="Goals"
  description="What the agents are working towards on this target. Pinned goals first. New goals start from this target's goal defaults."
  centered={app.drawerHidden}
>
  {#snippet actions()}
    <Button
      size="page"
      variant="outline"
      title="Target settings › Goal defaults: what a new goal starts with"
      onclick={() => app.openTargetSettings()}
    >
      <IconSliders width="14" height="14" />
      Defaults
    </Button>
    <span class="split">
      <button
        type="button"
        class="split-main"
        title="New goal, starting from this target's goal defaults"
        onclick={() => app.openGoalDialog("defaults")}
      >
        <IconPlus width="14" height="14" />
        New goal
      </button>
      <MenuButton
        label="More ways to start a goal"
        title="More ways to start a goal"
        triggerClass="split-more"
        align="end"
        width={280}
        items={[
          {
            id: "defaults",
            label: "New goal",
            hint: "Starts from this target's goal defaults",
          },
          {
            id: "built_in",
            label: "Start from built-in defaults",
            hint: "Ignores this target's goal defaults for this goal",
          },
        ]}
        onpick={(id) => {
          app.openGoalDialog(id === "built_in" ? "built_in" : "defaults");
        }}
      >
        {#snippet trigger()}<IconAngleDown width="13" height="13" />{/snippet}
      </MenuButton>
    </span>
  {/snippet}

  {#snippet body()}
    {#if app.goalsState === "failed"}
      <div class="notice">
        <Banner tone="danger">
          {app.goalsDetail}
        </Banner>
        <Button onclick={() => void app.loadGoals(app.viewTargetId)}>
          Try again
        </Button>
      </div>
    {:else if goals.length === 0 && app.goalsState !== "ready"}
      <p class="quiet" role="status">Reading this target's goals…</p>
    {:else if goals.length === 0}
      <div class="empty">
        <p class="empty-lead">No goals in this target yet.</p>
        <p class="empty-more">
          A goal is two or three sentences saying what to establish — "check
          that a single-use coupon really is single-use". Write one and it stays
          here, running, until it is completed or you end it.
        </p>
        <Button
          variant="primary"
          onclick={() => app.openGoalDialog("defaults")}
        >
          New goal
        </Button>
      </div>
    {:else}
      <div class="list">
        <div class="toolbar">
          <label class="search">
            <IconSearch width="13" height="13" />
            <span class="visually-hidden">Search goals</span>
            <input
              bind:this={search}
              type="search"
              placeholder="Search goals"
              value={query}
              oninput={(event) => setQuery(event.currentTarget.value)}
            />
            {#if query !== ""}
              <button
                type="button"
                class="clear"
                aria-label="Clear the search"
                title="Clear the search"
                onclick={() => {
                  setQuery("");
                  search?.focus();
                }}
              >
                <IconClose width="11" height="11" />
              </button>
            {:else}
              <kbd aria-hidden="true">/</kbd>
            {/if}
          </label>

          <span
            class="filter"
            bind:this={filterRoot}
            onfocusout={(event) => {
              // Tabbing out of the toggle and its popover closes it.
              const next = event.relatedTarget;
              if (
                filterOpen &&
                next instanceof Node &&
                filterRoot !== undefined &&
                !filterRoot.contains(next)
              ) {
                filterOpen = false;
              }
            }}
          >
            <button
              bind:this={filterButton}
              type="button"
              class={["filter-button", filters.length > 0 && "on"]}
              aria-haspopup="true"
              aria-expanded={filterOpen}
              onclick={() => (filterOpen = !filterOpen)}
              onkeydown={(event) => {
                // Esc closes the popover from its toggle too, not only from inside it.
                if (event.key === "Escape" && filterOpen) {
                  event.preventDefault();
                  filterOpen = false;
                }
              }}
            >
              <IconFilter width="11" height="11" />
              <span class="filter-label">Status:</span>
              <span class="filter-value">{filterText}</span>
              <IconAngleDown width="11" height="11" />
            </button>
            {#if filterOpen}
              <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
              <div
                class="filter-pop"
                role="group"
                aria-label="Filter by status"
                tabindex="-1"
                onkeydown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    filterOpen = false;
                    filterButton?.focus();
                  }
                }}
              >
                {#each FILTERS as each, index (each.id)}
                  {#if index === FILTERS.length - 1}
                    <span class="rule" role="separator"></span>
                  {/if}
                  <label class="check">
                    <input
                      type="checkbox"
                      checked={filters.includes(each.id)}
                      onchange={() => toggleFilter(each.id)}
                    />
                    <span>{each.label}</span>
                    <span class="n">{countOf(each.id)}</span>
                  </label>
                {/each}
                <div class="pop-foot">
                  <button
                    type="button"
                    class="link"
                    onclick={() => {
                      filters = [];
                      page = 1;
                    }}>Clear</button
                  >
                  <span>Applies as you tick</span>
                </div>
              </div>
            {/if}
          </span>
          <span class="grow"></span>
          {#if filtering}
            <button type="button" class="link" onclick={clearFilters}>
              Clear filters
            </button>
          {/if}
        </div>

        <!--
          A row action that failed (Pause, Resume, Pin): which goal, and the server's words.
          Always in the DOM so a screen reader hears it arrive; empty until something fails.
        -->
        <p
          class={[
            "row-action-status",
            app.goalRowActionDetail === "" && "empty",
          ]}
          role="status"
        >
          {app.goalRowActionDetail}
        </p>
        {#if ordered.length === 0}
          <p class="no-match" role="status">
            No goals match{query.trim() === ""
              ? ""
              : ` “${query.trim()}”`}{filters.length === 0
              ? ""
              : ` with status ${filterText}`}.
            <button type="button" class="link" onclick={clearFilters}>
              Clear filters
            </button>
          </p>
        {:else}
          <table class="table">
            <thead>
              <tr>
                <th scope="col">Goal</th>
                <th scope="col">Intents</th>
                <th scope="col">Status</th>
                <th scope="col">Updated</th>
                <th scope="col" class="actions-head">Actions</th>
              </tr>
            </thead>
            {#if pinnedShown.length > 0}
              <tbody aria-label="Pinned">
                <tr class="band">
                  <th colspan="5" scope="colgroup">
                    Pinned
                    <span class="n">{pinnedTotal}</span>
                  </th>
                </tr>
                {#each pinnedShown as goal (goal.goalId)}
                  {@render row(goal)}
                {/each}
              </tbody>
            {/if}
            {#if otherShown.length > 0}
              <tbody aria-label="All other goals">
                {#if pinnedTotal > 0}
                  <tr class="band">
                    <th colspan="5" scope="colgroup">
                      All other goals
                      <span class="n">{ordered.length - pinnedTotal}</span>
                    </th>
                  </tr>
                {/if}
                {#each otherShown as goal (goal.goalId)}
                  {@render row(goal)}
                {/each}
              </tbody>
            {/if}
          </table>
          {#if filtering}
            <p class="matched">
              {ordered.length} of {goals.length} goals match{query.trim() === ""
                ? ""
                : ` “${query.trim()}”`}{filters.length === 0
                ? ""
                : ` with status ${filterText}`}.
            </p>
          {/if}
        {/if}

        <div class="pager">
          <span class="range">
            {#if ordered.length > 0}
              {first}–{last} of {ordered.length}{filtering ? " matching" : ""}
            {/if}
          </span>
          <span class="grow"></span>
          <!-- A8 G1: the design's dropdown, as the Intents tab's (bug-forge C2). -->
          <span class="size">Rows per page</span>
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
              page = 1;
            }}
          >
            {#snippet trigger()}
              <span>{pageSize}</span>
              <IconAngleDown width="10" height="10" aria-hidden="true" />
            {/snippet}
          </MenuButton>
          <nav class="pages" aria-label="Pages">
            <button
              type="button"
              class="icon"
              aria-label="Previous page"
              title="Previous page"
              disabled={page <= 1}
              onclick={() => (page -= 1)}
            >
              <IconAngleLeft width="12" height="12" />
            </button>
            {#each Array.from({ length: pages }, (_, index) => index + 1) as each (each)}
              <button
                type="button"
                class={["page", each === page && "current"]}
                aria-current={each === page ? "page" : undefined}
                aria-label="Page {each}"
                onclick={() => (page = each)}>{each}</button
              >
            {/each}
            <button
              type="button"
              class="icon"
              aria-label="Next page"
              title="Next page"
              disabled={page >= pages}
              onclick={() => (page += 1)}
            >
              <IconAngleRight width="12" height="12" />
            </button>
          </nav>
        </div>
      </div>
    {/if}
  {/snippet}
</PageFrame>

{#if app.goalDialogOpen}
  <Modal title="New goal" onclose={() => app.closeGoalDialog()}>
    {#snippet body()}
      <form
        id="new-goal"
        onsubmit={(event) => {
          event.preventDefault();
          void app.createGoal();
        }}
      >
        <div class="area">
          <label for="goal-objective">Goal</label>
          <!-- Focus starts here: the goal is the one thing the dialog asks for. -->
          <textarea
            {@attach (node) => node.focus()}
            id="goal-objective"
            rows="5"
            placeholder="Two or three sentences saying what to establish. Check that a single-use coupon really is single-use: two checkouts submitted at the same moment should not both receive the discount."
            bind:value={app.goalTitle}
            disabled={app.goalCreating}
            aria-invalid={app.goalCreateDetail !== ""}
            aria-describedby={app.goalCreateDetail !== ""
              ? "goal-objective-error"
              : undefined}></textarea>
          {#if app.goalCreateDetail !== ""}
            <p class="error" id="goal-objective-error" role="alert">
              {app.goalCreateDetail}
            </p>
          {/if}
        </div>
        <!-- How the goal ends (round goaldef; UAT items 5 and 7). -->
        <label class="tick" for="goal-ends-on-finding">
          <input
            id="goal-ends-on-finding"
            type="checkbox"
            bind:checked={app.goalEndsOnFinding}
            disabled={app.goalCreating}
            aria-describedby="goal-ends-on-finding-hint"
          />
          <span>Ends on a finding</span>
        </label>
        <p class="tick-hint" id="goal-ends-on-finding-hint">
          {#if app.goalEndsOnFinding}
            The planner closes it met only on an accepted finding.
          {:else}
            A knowledge goal: the planner can close it met with no finding.
          {/if}
        </p>
        <div class="area">
          <label for="goal-positive-criterion">
            When should this goal be ended as a confident positive
            <span class="optional">Optional</span>
          </label>
          <textarea
            id="goal-positive-criterion"
            rows="2"
            maxlength={GOAL_CRITERION_MAX_CHARS}
            bind:value={app.goalPositiveCriterion}
            disabled={app.goalCreating}></textarea>
        </div>
        <div class="area">
          <label for="goal-negative-criterion">
            When should this goal be ended as a confident negative
            <span class="optional">Optional</span>
          </label>
          <textarea
            id="goal-negative-criterion"
            rows="2"
            maxlength={GOAL_CRITERION_MAX_CHARS}
            bind:value={app.goalNegativeCriterion}
            disabled={app.goalCreating}></textarea>
        </div>
        <p class="source">
          {#if app.goalSettingsFrom === "built_in"}
            Starts from the built-in defaults: the main agent alone, on the
            server's default harness, model and thinking.
          {:else if app.goalSettings.defaultsState === "loading" || defaults === undefined}
            <!-- Read again on every opening: until it lands, no version is claimed. -->
            Starts from a copy of this target's goal defaults (loading the target's
            defaults…).
          {:else if defaults.version > 0}
            Starts from a copy of this target's goal defaults (v{defaults.version}).
          {:else}
            Starts from a copy of this target's goal defaults, which are the
            built-in ones until you save some.
          {/if}
        </p>
      </form>
    {/snippet}

    {#snippet footer()}
      <Button
        variant="quiet"
        disabled={app.goalCreating}
        onclick={() => app.closeGoalDialog()}
      >
        Cancel
      </Button>
      <Button
        variant="primary"
        loading={app.goalCreating}
        disabled={app.goalTitle.trim() === ""}
        onclick={() => void app.createGoal()}
      >
        {app.goalCreating ? "Creating…" : "Create goal"}
      </Button>
    {/snippet}
  </Modal>
{/if}

<style>
  .quiet {
    margin: 24px 0;
    font-size: 13px;
    color: var(--text-faint);
  }
  .notice {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 12px;
    margin: 8px 0 0;
  }
  .empty {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    max-width: 460px;
    margin: 24px 0;
  }
  .empty-lead {
    margin: 0;
    font: 530 14px/var(--lh-base) var(--font-sans);
  }
  .empty-more {
    margin: 0 0 8px;
    font-size: 13px;
    line-height: var(--lh-base);
    color: var(--text-muted);
  }

  /* ── The split button: New goal, and its chevron ─────────────────────── */
  .split {
    display: inline-flex;
    align-items: stretch;
    height: 34px;
    border-radius: 8px;
    background: var(--bg-inverse);
  }
  .split-main {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 0 14px;
    border: 0;
    border-radius: 8px 0 0 8px;
    background: transparent;
    color: var(--text-inverse);
    font: 600 13px/1 var(--font-sans);
    cursor: pointer;
  }
  .split :global(.split-more) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 34px;
    border: 0;
    border-left: 1px solid
      color-mix(in srgb, var(--text-inverse) 25%, transparent);
    border-radius: 0 8px 8px 0;
    background: transparent;
    color: var(--text-inverse);
    cursor: pointer;
  }
  .split-main:hover,
  .split :global(.split-more:hover) {
    background: color-mix(in srgb, var(--text-inverse) 8%, transparent);
  }
  .split-main:focus-visible,
  .split :global(.split-more:focus-visible) {
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
  }

  /* ── The list ───────────────────────────────────────────────────────── */
  .list {
    display: flex;
    flex-direction: column;
    min-height: 100%;
  }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 12px;
  }
  .search {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    width: 340px;
    max-width: 40%;
    height: 32px;
    padding: 0 10px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-layer-01);
    color: var(--icon-muted);
  }
  .search:focus-within {
    border-color: var(--border-strong);
  }
  .search input {
    flex: 1;
    min-width: 0;
    border: 0;
    background: transparent;
    color: var(--text-base);
    font: 400 13px/1 var(--font-sans);
    outline: none;
  }
  .search input::-webkit-search-cancel-button {
    display: none;
  }
  kbd {
    padding: 1px 5px;
    border: 1px solid var(--border-base);
    border-radius: 4px;
    color: var(--text-faint);
    font: 400 11px/14px var(--font-mono);
  }
  .clear {
    display: inline-flex;
    padding: 4px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .filter {
    position: relative;
  }
  .filter-button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 32px;
    padding: 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: transparent;
    color: var(--icon-muted);
    font: 400 13px/1 var(--font-sans);
    cursor: pointer;
  }
  .filter-button.on {
    border-color: var(--border-strong);
  }
  .filter-label {
    color: var(--text-muted);
  }
  .filter-value {
    color: var(--text-base);
    font-weight: 500;
  }
  .filter-pop {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    z-index: 30;
    display: flex;
    flex-direction: column;
    gap: 2px;
    width: 300px;
    padding: 6px;
    border: 1px solid var(--border-base);
    border-radius: 10px;
    background: var(--bg-layer-01);
    box-shadow: var(--elevation-floating);
  }
  .check {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 8px;
    border-radius: 6px;
    color: var(--text-base);
    font: 400 13px/18px var(--font-sans);
    cursor: pointer;
  }
  .check:hover {
    background: var(--overlay-hover);
  }
  .check .n {
    margin-left: auto;
  }
  .n {
    color: var(--text-faint);
    font: 400 11px/1 var(--font-mono);
  }
  .rule {
    height: 1px;
    margin: 4px 0;
    background: var(--border-muted);
  }
  .pop-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 8px 2px;
    border-top: 1px solid var(--border-muted);
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  .link {
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
    text-decoration: underline;
    cursor: pointer;
  }
  .grow {
    flex: 1;
  }
  .table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }
  thead th {
    padding: 0 12px 10px;
    border-bottom: 1px solid var(--border-muted);
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-align: left;
    text-transform: uppercase;
  }
  /* The goal column takes what the others leave; Actions holds A8's five fixed buttons. */
  thead th:nth-child(2) {
    width: 17%;
  }
  thead th:nth-child(3) {
    width: 17%;
  }
  /* Room for "21. Dez." and "yesterday" on one line; the longer forms ("yesterday 18:02",
     a date with its year) take a second one. A share of the width would not hold them. */
  thead th:nth-child(4) {
    width: 92px;
  }
  thead th:nth-child(5) {
    width: 168px;
  }
  .actions-head {
    text-align: right !important;
  }
  .band th {
    padding: 16px 12px 8px;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-align: left;
    text-transform: uppercase;
  }
  .row td {
    padding: 14px 12px;
    border-bottom: 1px solid var(--border-muted);
    vertical-align: middle;
  }
  .row:hover td {
    background: var(--overlay-hover);
  }
  .title {
    display: -webkit-box;
    overflow: hidden;
    color: var(--text-base);
    /* A8 G1: 500, three lines at most. */
    font: 500 13px/20px var(--font-sans);
    text-decoration: none;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow-wrap: anywhere;
  }
  .title:hover {
    text-decoration: underline;
  }
  .ended .title {
    color: var(--text-muted);
    font-weight: 500;
  }
  /* How the goal ends, on one line under its title (round goaldef). */
  .definition {
    display: block;
    overflow: hidden;
    margin-top: 2px;
    color: var(--text-faint);
    font: 400 12px/17px var(--font-sans);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .intents {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-mono);
  }
  .status {
    font: 500 13px/18px var(--font-sans);
  }
  .state,
  .attention {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .state {
    color: var(--text-base);
  }
  /* Running is green, dot and word (bug-forge 6). */
  .state.running {
    color: var(--running-fg);
  }
  .ended .state {
    color: var(--text-muted);
  }
  .attention {
    margin-top: 2px;
    color: var(--state-fg-warning);
    font: 400 12px/16px var(--font-sans);
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--running-fg);
  }
  .updated {
    color: var(--text-faint);
    font: 400 12px/18px var(--font-mono);
  }
  .updated.warn {
    color: var(--state-fg-warning);
  }
  .row-actions {
    padding-right: 4px !important;
    text-align: right;
    white-space: nowrap;
  }
  /* A narrow page (a tablet with the rail open): the five buttons take two lines, three and
     two, and the goal's title gets the room. */
  @container (max-width: 640px) {
    thead th:nth-child(5) {
      width: 112px;
    }
    .row-actions {
      white-space: normal;
    }
  }
  .icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--icon-muted);
    vertical-align: middle;
    cursor: pointer;
  }
  .icon:hover:not(:disabled):not([aria-disabled="true"]) {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
  .icon.pressed {
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  .icon:disabled,
  .icon[aria-disabled="true"] {
    color: var(--icon-faint);
    cursor: default;
  }
  .icon:focus-visible,
  .title:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .row-action-status {
    margin: 4px 0 8px;
    color: var(--state-fg-danger);
    font: 400 12px/18px var(--font-sans);
  }
  .row-action-status.empty {
    margin: 0;
  }
  .no-match,
  .matched {
    margin: 12px 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  /* Every bottom bar in a screen is 41px tall. */
  .pager {
    bottom: 0;
    display: flex;
    align-items: center;
    gap: 12px;
    height: 41px;
    margin-top: auto;
    border-top: 1px solid var(--border-muted);
    /* Opaque and above the rows it sticks over, so none shows through underneath. */
    position: sticky;
    z-index: 2;
    background: var(--bg-base);
  }
  /*
   * The scroller keeps 28px of padding under its content (PageFrame's body), and a sticky
   * pager stops above that padding: rows scrolling through the strip below it would show.
   * This covers the strip, so nothing shows through underneath the pager.
   */
  .pager::after {
    content: "";
    position: absolute;
    top: 100%;
    right: 0;
    left: 0;
    height: 28px;
    background: var(--bg-base);
  }
  .range {
    color: var(--text-muted);
    font: 400 12px/1 var(--font-mono);
  }
  .size {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: var(--text-muted);
    font: 400 12px/1 var(--font-sans);
  }
  .pager :global(.page-size) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    box-sizing: border-box;
    height: 28px;
    padding: 0 8px;
    border: 1px solid var(--border-base);
    border-radius: 5px;
    background: none;
    color: var(--text-base);
    font: 400 12px/16px var(--font-mono);
    cursor: pointer;
  }
  .pages {
    display: inline-flex;
    gap: 2px;
  }
  .page {
    min-width: 28px;
    height: 28px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text-muted);
    font: 400 12px/1 var(--font-mono);
    cursor: pointer;
  }
  .page.current {
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  form {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .area {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .area label {
    font: 530 13px/var(--lh-compact) var(--font-sans);
    color: var(--text-base);
  }
  textarea {
    width: 100%;
    min-height: 120px;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
    color: var(--text-base);
    font: 400 16px/24px var(--font-sans);
    resize: vertical;
  }
  textarea::placeholder {
    color: var(--text-faint);
  }
  /* The two ending criteria (round goaldef): optional, so shorter than the goal's own box. */
  #goal-positive-criterion,
  #goal-negative-criterion {
    min-height: 60px;
    font: 400 14px/21px var(--font-sans);
  }
  .tick {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--text-base);
    font: 530 13px/var(--lh-compact) var(--font-sans);
  }
  .tick input {
    width: 15px;
    height: 15px;
    margin: 0;
    accent-color: var(--text-base);
  }
  /* Its own class: `.source` is the settings line below, and stays the dialog's only one. */
  .tick-hint {
    margin: -10px 0 0;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
  .optional {
    margin-left: 6px;
    color: var(--text-faint);
    font-weight: 400;
  }
  textarea[aria-invalid="true"] {
    border-color: var(--state-border-danger);
  }
  .error {
    margin: 0;
    color: var(--state-fg-danger);
    font-size: 12px;
    line-height: var(--lh-compact);
  }
  .source {
    margin: 0;
    color: var(--text-muted);
    font: 400 12px/17px var(--font-sans);
  }
</style>
