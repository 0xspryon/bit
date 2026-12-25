<script lang="ts">
  /**
   * The open goal's intents in four groups (round intentgroups, A22): what needs the operator
   * first, with its decision buttons on the row; what runs; what is up next, in its order;
   * and Finished, folded, its results counted in its heading. A group with no row is left
   * out. Above them the toolbar: search, the status filter, how many match, New intent. Only
   * Finished has pages, and only while it is open. A row is {@link IntentRow}; its chevron
   * opens its details under it.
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
   * **A row that was approved or declined here stays where it was**, as one quiet line, until
   * the operator acts on another row or leaves the tab. The rows are one keyed list across the
   * groups, so a row that moves takes its open card and anything typed in it along; focus
   * goes with it, never to the page.
   */
  import { tick, untrack } from "svelte";

  import {
    goalIsOpen,
    goalNeverStarted,
    type IntentStatus,
    type IntentView,
  } from "@bit/contracts";

  import Button from "./Button.svelte";
  import IntentDialogs from "./IntentDialogs.svelte";
  import IntentRow from "./IntentRow.svelte";
  import IntentRunOrder from "./IntentRunOrder.svelte";
  import IntentStatusMark from "./IntentStatusMark.svelte";
  import MenuButton, { type MenuItem } from "./MenuButton.svelte";
  import {
    INTENT_STATUS_FILTER,
    dimensionShort,
    intentFilterLabel,
    intentActions,
    pageOf,
    withReason,
  } from "../goalFormat";
  import {
    IconAngleDown,
    IconAngleLeft,
    IconAngleRight,
    IconFilter,
    IconPlus,
    IconSearch,
  } from "../icons";
  import {
    actOnIntent,
    focusAfterStop,
    type RowActionId,
  } from "../intentActs.svelte";
  import {
    INTENT_GROUPS,
    finishedResults,
    groupIntents,
    intentGroupLabel,
    intentGroupOf,
    type IntentGroup,
    type SettledRow,
  } from "../intentGroups";
  import { ATTEMPT_FOCUS_MS, type App } from "../app.svelte";

  let { app }: { app: App } = $props();

  // Back on the table, an intent's page opens from its top again.
  untrack(() => app.intentPagesLeft.clear());

  /** The page sizes the footer offers (H4). */
  const PAGE_SIZES = [25, 50, 100] as const;

  const rowOf = (intentId: string): HTMLElement | null =>
    document.querySelector<HTMLElement>(
      `tr[data-intent="${CSS.escape(intentId)}"]`,
    );

  /**
   * Focus on the row's menu, or its question, when the control pressed is gone with what
   * offered it (M1); a row folded away with Finished leaves it to that heading.
   */
  const focusRow = (intentId: string): void => {
    const row = rowOf(intentId);
    (
      row?.querySelector<HTMLElement>(".row-menu") ??
      row?.querySelector<HTMLElement>("button.expand") ??
      document.getElementById("intents-finished-toggle") ??
      document.getElementById("intents-heading")
    )?.focus({ preventScroll: true });
  };

  focusAfterStop(
    () => app,
    (intentId) => ({
      attempts: document.getElementById(`intent-details-${intentId}`),
      fallback: document.querySelector<HTMLElement>(
        `tr[data-intent="${CSS.escape(intentId)}"] .row-menu`,
      ),
    }),
  );

  /**
   * An intent opened from elsewhere — Overview's Recent intent changes (slice 5b), an asset's
   * observation link, Agent sessions' worker row (bug-forge 7): Finished opens on the
   * page that holds it, the row scrolled to and its question button focused — never the page.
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
    if (!app.intents.some((each) => each.intentId === want.intentId)) {
      // Left from the page of one this goal does not have: there is no row to go to.
      if (want.left === true && app.intentsRead)
        void tick().then(() => {
          document.getElementById("intents-heading")?.focus();
          if (app.intentShown === want) app.intentShown = null;
        });
      return;
    }
    // Its row must be on the page: a filter that hides it is lifted, and the page moves. Not
    // for one whose own page was just left (A20): the tab comes back as it was.
    if (
      untrack(() => !filtered.some((each) => each.intentId === want.intentId))
    ) {
      if (want.left === true) {
        void tick().then(() => {
          document.getElementById("intents-heading")?.focus();
          if (app.intentShown === want) app.intentShown = null;
        });
        return;
      }
      app.intentStatusFilter = "all";
      app.intentSearch = "";
    }
    untrack(() => {
      showFinished(want.intentId, true);
    });
    void tick().then(() => {
      const row = document.querySelector<HTMLElement>(
        `tr[data-intent="${CSS.escape(want.intentId)}"]`,
      );
      const button = row?.querySelector<HTMLElement>("button.expand");
      if (button === null || button === undefined) return;
      row?.scrollIntoView?.({
        block: want.left === true ? "center" : "start",
      });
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

  let goal = $derived(app.openGoalView);
  /** The intents the filter and the search leave, in the server's order. */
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
  let goalEnded = $derived(goal !== undefined && !goalIsOpen(goal.status));
  let filtering = $derived(
    app.intentStatusFilter !== "all" || app.intentSearch.trim() !== "",
  );

  /** The row that was just approved or declined, and the height it had. */
  let held = $state<(SettledRow & { readonly height: number }) | undefined>();
  let heldIntent = $derived(
    held === undefined
      ? undefined
      : app.intents.find((each) => each.intentId === held?.intentId),
  );
  let decided = $derived(
    heldIntent !== undefined && heldIntent.status !== "proposed",
  );
  // Decline… was cancelled, or refused and put away: nothing was decided.
  $effect(() => {
    if (held === undefined || app.intentDialog !== null) return;
    if (app.intentMovingId === "" && !decided) held = undefined;
  });

  /** Every intent of the goal by group, and those the filter leaves, the held row always. */
  let groups = $derived(groupIntents(app.intents, held));
  let shown = $derived(
    filtering
      ? groupIntents(
          app.intents.filter(
            (each) => each === heldIntent || filtered.includes(each),
          ),
          held,
        )
      : groups,
  );
  /** How many a heading counts: the decided row is no longer one of its group's. */
  const countOf = (group: IntentGroup, rows: readonly IntentView[]): number =>
    rows.length - (decided && held?.group === group ? 1 : 0);

  /**
   * A match in Finished opens it, and clearing the filter closes it again unless the operator
   * had opened it; while filtering, its heading still folds it.
   */
  let foldedInFilter = $state(false);
  $effect(() => {
    if (!filtering) foldedInFilter = false;
  });
  let finishedOpen = $derived(
    filtering ? !foldedInFilter : app.intentsFinishedOpen,
  );
  const toggleFinished = (): void => {
    const open = !finishedOpen;
    app.intentsFinishedOpen = open;
    foldedInFilter = !open;
    // An unfolded row goes with it, so the group opens again as a list.
    if (
      !open &&
      groups.finished.some((each) => each.intentId === app.intentExpanded)
    )
      app.intentExpanded = "";
  };
  /**
   * Opens Finished on the page that holds an intent, when that is where it is. Where a filter
   * holds it open already it stays so only when the intent was `asked` for from elsewhere.
   */
  const showFinished = (intentId: string, asked = false): void => {
    const at = shown.finished.findIndex((each) => each.intentId === intentId);
    if (at < 0) return;
    if (!finishedOpen || asked) app.intentsFinishedOpen = true;
    foldedInFilter = false;
    app.intentListPage = Math.floor(at / app.intentListPageSize);
  };
  // An unfolded intent that ends while it is read stays in sight, in its new group.
  let expandedEnded = $derived(
    groups.finished.some((each) => each.intentId === app.intentExpanded)
      ? app.intentExpanded
      : "",
  );
  $effect(() => {
    const intentId = expandedEnded;
    if (intentId !== "") untrack(() => showFinished(intentId));
  });
  let paged = $derived(
    pageOf(shown.finished, app.intentListPage, app.intentListPageSize),
  );

  /** The table as one list: each group's heading, then its rows. */
  type Line =
    | {
        readonly key: string;
        readonly group: IntentGroup;
        readonly count: number;
        readonly of: number;
      }
    | { readonly key: string; readonly intent: IntentView };
  let lines = $derived(
    INTENT_GROUPS.flatMap((group): readonly Line[] => {
      const rows = shown[group];
      if (rows.length === 0) return [];
      const visible =
        group !== "finished" ? rows : finishedOpen ? paged.rows : [];
      return [
        {
          key: `group:${group}`,
          group,
          count: countOf(group, rows),
          of: countOf(group, groups[group]),
        },
        ...visible.map((intent) => ({ key: intent.intentId, intent })),
      ];
    }),
  );

  /**
   * A row that moves — decided, started, ended, put in another order — loses the focus it had:
   * the browser drops it from an element that is taken out of its place. It is given back to
   * the same control, or to the row's menu when that control is gone.
   */
  $effect.pre(() => {
    void lines;
    const had = document.activeElement;
    const row = had?.closest<HTMLElement>("[data-intent], [data-intent-part]");
    const intentId = row?.dataset["intent"] ?? row?.dataset["intentPart"];
    if (!(had instanceof HTMLElement) || intentId === undefined) return;
    void tick().then(() => {
      if (had.isConnected) {
        if (document.activeElement !== had && onPage())
          had.focus({ preventScroll: true });
      }
      if (onPage()) focusRow(intentId);
    });
  });
  const onPage = (): boolean =>
    document.activeElement === null || document.activeElement === document.body;

  /** Lets the decided row go to its group, folded. */
  const release = (): void => {
    if (decided && held?.intentId === app.intentExpanded)
      app.intentExpanded = "";
    held = undefined;
  };
  // A decision on another row's card, or a dialog opened from it, is an action too.
  $effect(() => {
    if (!decided || held === undefined) return;
    const others = [app.intentMovingId, app.intentDialog?.intentId ?? ""];
    if (
      app.triage.busy !== "" ||
      app.reports.busy !== "" ||
      others.some((each) => each !== "" && each !== held?.intentId)
    )
      untrack(release);
  });

  /**
   * One action on a row. It is what ends the quiet line of the row decided before it; an
   * answer to a proposal leaves one of its own.
   */
  const act = async (
    intent: IntentView,
    action: RowActionId,
    subjectId = "",
  ): Promise<void> => {
    const intentId = intent.intentId;
    release();
    held =
      intent.status === "proposed" &&
      (action === "approve" || action === "reject")
        ? {
            intentId,
            group: intentGroupOf(intent),
            since: intent.needsYou?.[0]?.since ?? 0,
            height: rowOf(intentId)?.offsetHeight ?? 0,
          }
        : undefined;
    if (action === "retriage") {
      const triage = intent.triagePending?.find(
        (each) => each.triageId === subjectId,
      );
      if (triage !== undefined) await app.triage.retriage(triage);
    } else if (action === "rerun") await app.reports.decide(subjectId, "rerun");
    else {
      await actOnIntent(app, intent, action, () => {
        focusRow(intentId);
      });
      return;
    }
    await tick();
    if (onPage()) focusRow(intentId);
  };
  // Declined in the dialog: its opener is gone from the row, so focus comes to the row.
  $effect(() => {
    if (app.intentDialog !== null || !decided || heldIntent === undefined)
      return;
    const { intentId } = heldIntent;
    void tick().then(() => {
      if (onPage()) focusRow(intentId);
    });
  });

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

{#snippet heading(line: {
  readonly group: IntentGroup;
  readonly count: number;
  readonly of: number;
})}
  <span class="group-name">{intentGroupLabel(line.group, goalEnded)}</span>
  <span class="group-count mono" data-group-count
    >{filtering
      ? `${String(line.count)} of ${String(line.of)}`
      : line.count}</span
  >
{/snippet}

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
        oninput={() => (app.intentListPage = 0)}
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
        app.intentListPage = 0;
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
    <span class="matches" role="status"
      >{filtering && app.intents.length > 0
        ? `${String(filtered.length)} of ${String(app.intents.length)} ${app.intents.length === 1 ? "intent" : "intents"}`
        : ""}</span
    >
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
      <!-- The roles are spelled out: at tablet width the rows are laid out as a grid, and a
           browser then forgets that they are a table's. -->
      <!-- svelte-ignore a11y_no_redundant_roles -->
      <table class="table" role="table" aria-labelledby="intents-heading">
        <colgroup>
          <col />
          <col class="col-status" />
          <col class="col-attempts" />
          <col class="col-actions" />
        </colgroup>
        <thead role="rowgroup">
          <tr role="row">
            <th role="columnheader" scope="col">Intent</th>
            <th role="columnheader" scope="col">Status</th>
            <th role="columnheader" scope="col">Attempts</th>
            <th role="columnheader" scope="col"
              ><span class="sr-only">Actions</span></th
            >
          </tr>
        </thead>
        <tbody role="rowgroup">
          {#each lines as line (line.key)}
            {#if "intent" in line}
              <IntentRow
                {app}
                intent={line.intent}
                decided={decided && held?.intentId === line.intent.intentId
                  ? held
                  : undefined}
                {dimensionWords}
                {dimensionAbout}
                onact={(intent, action, subjectId) =>
                  void act(intent, action, subjectId)}
              />
            {:else}
              <tr role="row" class="group" data-intent-group={line.group}>
                <th role="rowheader" scope="colgroup" colspan="4">
                  {#if line.group === "finished"}
                    <div class="group-head">
                      <h3>
                        <button
                          type="button"
                          id="intents-finished-toggle"
                          class="fold"
                          aria-expanded={finishedOpen}
                          onclick={toggleFinished}
                        >
                          <span class="chevron" aria-hidden="true"
                            ><IconAngleRight width="11" height="11" /></span
                          >
                          {@render heading(line)}
                        </button>
                      </h3>
                      <ul class="results" aria-label="Finished, by result">
                        {#each finishedResults(shown.finished) as result (result.label)}
                          <li data-result={result.label}>
                            <IntentStatusMark
                              status={result.status}
                              words={result.label}
                            />
                            <span class="mono">{result.count}</span>
                          </li>
                        {/each}
                      </ul>
                    </div>
                  {:else}
                    <h3>{@render heading(line)}</h3>
                    {#if line.group === "up_next" && app.intentRunOrder !== undefined && shown.up_next.some((intent) => intent.runsNext !== undefined)}
                      <!-- Once, above the rows that say their places (round intentorder). -->
                      <div class="order">
                        <IntentRunOrder order={app.intentRunOrder} />
                      </div>
                    {/if}
                  {/if}
                </th>
              </tr>
            {/if}
          {/each}
        </tbody>
      </table>
      {#if lines.length === 0}
        <p class="hint empty">No intent matches this filter.</p>
      {/if}
    </div>

    {#if finishedOpen && shown.finished.length > PAGE_SIZES[0]}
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
            current: size === app.intentListPageSize,
          }))}
          onpick={(id) => {
            app.intentListPageSize = Number(id);
            app.intentListPage = 0;
          }}
        >
          {#snippet trigger()}
            <span>{app.intentListPageSize}</span>
            <IconAngleDown width="10" height="10" aria-hidden="true" />
          {/snippet}
        </MenuButton>
        <nav class="pager" aria-label="Pages of finished intents">
          <button
            type="button"
            class="page-step"
            aria-label="Previous page"
            disabled={paged.page === 0}
            onclick={() => (app.intentListPage = paged.page - 1)}
            ><IconAngleLeft width="12" height="12" /></button
          >
          {#each Array.from({ length: paged.pages }, (_, index) => index) as index (index)}
            <button
              type="button"
              class={["page-number", index === paged.page && "current"]}
              aria-current={index === paged.page ? "page" : undefined}
              aria-label="Page {index + 1}"
              onclick={() => (app.intentListPage = index)}>{index + 1}</button
            >
          {/each}
          <button
            type="button"
            class="page-step"
            aria-label="Next page"
            disabled={paged.page >= paged.pages - 1}
            onclick={() => (app.intentListPage = paged.page + 1)}
            ><IconAngleRight width="12" height="12" /></button
          >
        </nav>
      </div>
    {/if}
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
    flex: 0 1 300px;
    box-sizing: border-box;
    min-width: 0;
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
  .toolbar :global(button) {
    flex: none;
    white-space: nowrap;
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

  .matches {
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    white-space: nowrap;
  }

  /*
   * A22's table: grid columns 1fr · 200 · 84 · 92. ("ATTEMPTS", about 58px at 11px with the
   * tracking, needs 84 beside 12px padding each side.) It scrolls under its header row; the
   * footer stays at the tab's foot.
   */
  .scroller {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  .table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }
  .col-status {
    width: 200px;
  }
  .col-attempts {
    width: 84px;
  }
  .col-actions {
    width: 92px;
  }
  thead th {
    position: sticky;
    top: 0;
    z-index: 2;
    height: 32px;
    padding: 0 12px;
    border-bottom: 1px solid var(--border-base);
    background: var(--bg-base);
    color: var(--text-faint);
    font: 500 11px/16px var(--font-sans);
    letter-spacing: 0.04em;
    text-align: left;
    text-transform: uppercase;
  }
  .group > th {
    padding: 16px 12px 8px;
    border-bottom: 1px solid var(--border-muted);
    text-align: left;
    font-weight: 400;
  }
  h3 {
    margin: 0;
    color: var(--text-muted);
    font: 600 11px/16px var(--font-sans);
  }
  .group-name {
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  [data-intent-group="needs_you"] .group-name,
  [data-intent-group="needs_you"] .group-count {
    color: var(--state-fg-warning);
  }
  .group-count {
    margin-left: 6px;
    color: var(--text-faint);
    font-weight: 400;
  }
  .order {
    max-width: 760px;
    margin-top: 4px;
  }
  .group-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 20px;
  }
  .fold {
    display: inline-flex;
    align-items: center;
    margin: -6px -8px;
    padding: 6px 8px;
    border: 0;
    border-radius: 4px;
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .fold:hover {
    background: var(--overlay-hover);
  }
  .fold:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .chevron {
    display: inline-flex;
    margin-right: 8px;
    color: var(--icon-faint);
    transition: transform 120ms ease;
  }
  .fold[aria-expanded="true"] .chevron {
    transform: rotate(90deg);
  }
  .results {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 16px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .results li {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--text-base);
    font: 400 12px/16px var(--font-mono);
  }
  .results :global(.status) {
    gap: 5px;
    color: var(--text-muted);
    font-weight: 400;
  }
  /*
   * A tablet: no Attempts column, no header row, and each row is a grid of its own
   * ({@link IntentRow}), its buttons under the question.
   */
  @media (max-width: 900px) {
    /* The search field keeps room for a word: how many match goes under the toolbar. */
    .toolbar {
      flex-wrap: wrap;
    }
    .search {
      flex: 100 1 130px;
      max-width: 300px;
      min-width: 130px;
    }
    .matches:not(:empty) {
      order: 1;
      flex: 1 0 100%;
    }
    .table,
    .table > tbody,
    .group,
    .group > th {
      display: block;
    }
    .table > colgroup {
      display: none;
    }
    .table > thead {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0 0 0 0);
    }
    .fold {
      min-height: 44px;
      margin-block: -14px;
    }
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
