<script lang="ts">
  /**
   * The Event log (A18, round obev): every change bit recorded on the target, newest first,
   * with the search and the Kind groups run on the server, a pager, and rows that expand in
   * place. Read-only.
   *
   * Each row holds only what the event holds: the clock time under a day line, the kind as a
   * short label (the raw dotted name is its tooltip), who caused it, what it is about as
   * links, and its detail chips — never JSON, two at most with +N for the rest. Consecutive
   * rows with one cause read as a burst (E4): the cause once, a bar tying the rest to it.
   * New events wait behind a pill rather than pushing the rows being read down (E4).
   */
  import {
    EVENT_GROUPS,
    EVENT_GROUP_LABELS,
    EVENT_PAGE_SIZES,
    eventCauseWords,
    eventLabel,
    shortAttemptId,
    type EventGroup,
    type EventRowView,
  } from "@bit/contracts";

  import Pager from "../components/Pager.svelte";
  import {
    IconAngleDown,
    IconAngleRight,
    IconArrowUp,
    IconSearch,
  } from "../icons";
  import type { App } from "../app.svelte";
  import {
    aboutShown,
    clockTime,
    countText,
    eventLines,
    kindButtonLabel,
    noEventMatch,
  } from "../eventLogText";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";

  let { app }: { app: App } = $props();

  const log = $derived(app.eventLog);
  const view = $derived(log.view);
  const targetId = $derived(app.viewTargetId);
  let now = $derived.by(() => {
    void view;
    return Date.now();
  });
  let lines = $derived(eventLines(view?.events ?? [], now));

  let searchInput = $state<HTMLInputElement | undefined>(undefined);
  let typed = $state("");
  let typing: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const q = log.q;
    if (q !== typed.trim() && searchInput !== document.activeElement) typed = q;
  });
  $effect(() => () => clearTimeout(typing));
  const onType = (value: string): void => {
    typed = value;
    clearTimeout(typing);
    typing = setTimeout(() => {
      if (value.trim() !== log.q.trim()) log.setFilters({ q: value.trim() });
    }, 250);
  };

  /* ── The Kind multi-select (E7) ─────────────────────────────────────────── */
  let kindOpen = $state(false);
  let kindActive = $state(0);
  let kindButton = $state<HTMLButtonElement | undefined>(undefined);
  let kindMenu = $state<HTMLDivElement | undefined>(undefined);
  const toggleGroup = (group: EventGroup): void => {
    const on = log.groups.includes(group);
    log.setFilters({
      groups: on
        ? log.groups.filter((each) => each !== group)
        : [...log.groups, group],
    });
  };
  const openKinds = (): void => {
    kindOpen = true;
    kindActive = 0;
    queueMicrotask(() => kindMenu?.focus());
  };
  const closeKinds = (refocus: boolean): void => {
    kindOpen = false;
    if (refocus) kindButton?.focus();
  };
  function onKindButtonKey(event: KeyboardEvent): void {
    if (event.key === "Enter" || event.key === "ArrowDown") {
      event.preventDefault();
      openKinds();
    }
  }
  function onKindMenuKey(event: KeyboardEvent): void {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        kindActive = (kindActive + 1) % EVENT_GROUPS.length;
        return;
      case "ArrowUp":
        event.preventDefault();
        kindActive =
          (kindActive - 1 + EVENT_GROUPS.length) % EVENT_GROUPS.length;
        return;
      case " ":
      case "Enter": {
        event.preventDefault();
        const group = EVENT_GROUPS[kindActive];
        if (group !== undefined) toggleGroup(group);
        return;
      }
      case "Escape":
      case "Tab":
        event.preventDefault();
        event.stopPropagation();
        closeKinds(true);
        return;
    }
  }
  function onDocumentPress(event: MouseEvent): void {
    if (!kindOpen || !(event.target instanceof Node)) return;
    if (kindMenu?.contains(event.target) || kindButton?.contains(event.target))
      return;
    closeKinds(false);
  }

  /* ── Rows ───────────────────────────────────────────────────────────────── */
  const follow = (place: Place, event: MouseEvent): void => {
    event.stopPropagation();
    if (!routedInApp(event)) return;
    event.preventDefault();
    void applyPlace(app, place);
  };

  const attemptPlace = (event: EventRowView, attemptId: string): Place => {
    const goalId = event.about.goal?.goalId;
    const intentId = event.about.intent?.intentId;
    return goalId !== undefined && intentId !== undefined
      ? { kind: "attempt", targetId, attemptId, goalId, intentId }
      : { kind: "attempt", targetId, attemptId };
  };

  /** The cause, when it is a worker's attempt: a link to its transcript. */
  const causePlace = (event: EventRowView): Place | undefined =>
    event.cause.kind === "attempt" && event.cause.attemptId !== undefined
      ? attemptPlace(event, event.cause.attemptId)
      : undefined;

  const goalPlace = (goalId: string): Place => ({
    kind: "goal",
    targetId,
    goalId,
    tab: "overview",
  });
  const intentPlace = (goalId: string, intentId: string): Place => ({
    kind: "goal",
    targetId,
    goalId,
    tab: "intents",
    intent: intentId,
  });
  const observationPlace = (observationId: string): Place => ({
    kind: "observations",
    targetId,
    open: observationId,
  });

  function onWindowKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || kindOpen) return;
    const target = event.target;
    const inField =
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable);
    if (event.key === "/" && !inField) {
      event.preventDefault();
      searchInput?.focus();
      return;
    }
    if (event.key !== "Escape") return;
    if (document.querySelector("dialog[open], [role='dialog'], [role='menu']"))
      return;
    if (log.expanded !== "") {
      event.preventDefault();
      log.expanded = "";
      return;
    }
    if (noMatch) {
      event.preventDefault();
      typed = "";
      log.clearFilters();
    }
  }

  let empty = $derived(view !== undefined && view.all === 0);
  let noMatch = $derived(
    view !== undefined && view.all > 0 && view.total === 0,
  );
</script>

<svelte:window onkeydown={onWindowKey} />
<svelte:document onclick={onDocumentPress} />

<div class="page">
  <header class="head">
    <h1>Event log</h1>
    <p class="lead">
      Every change bit recorded on this target, newest first. New events appear
      at the top while the page is open.
    </p>
  </header>

  <div class="filters">
    <label class="search" role="search">
      <IconSearch
        width="13"
        height="13"
        aria-hidden="true"
        class="search-icon"
      />
      <input
        bind:this={searchInput}
        value={typed}
        oninput={(event) => onType(event.currentTarget.value)}
        placeholder="Search events"
        aria-label="Search events"
      />
      <kbd aria-hidden="true">/</kbd>
    </label>
    <div class="kind">
      <button
        bind:this={kindButton}
        type="button"
        class={["kind-trigger", log.groups.length > 0 && "filled"]}
        aria-haspopup="listbox"
        aria-expanded={kindOpen}
        data-kind-button
        onclick={() => (kindOpen ? closeKinds(false) : openKinds())}
        onkeydown={onKindButtonKey}
      >
        <span class="trigger-label">Kind</span>
        <span>{kindButtonLabel(log.groups)}</span>
        <IconAngleDown width="12" height="12" aria-hidden="true" />
      </button>
      {#if kindOpen}
        <div
          bind:this={kindMenu}
          class="kind-menu"
          role="listbox"
          aria-label="Kinds"
          aria-multiselectable="true"
          tabindex="-1"
          aria-activedescendant="kind-{EVENT_GROUPS[kindActive]}"
          onkeydown={onKindMenuKey}
        >
          {#each EVENT_GROUPS as group, index (group)}
            {@const on = log.groups.includes(group)}
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <div
              id="kind-{group}"
              class={["option", index === kindActive && "active"]}
              role="option"
              tabindex="-1"
              aria-selected={on}
              data-group={group}
              onclick={() => {
                kindActive = index;
                toggleGroup(group);
              }}
            >
              <span class={["box", on && "on"]} aria-hidden="true">
                {#if on}<svg width="10" height="10" viewBox="0 0 24 24"
                    ><path
                      d="m5 12 5 5 9-10"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="3"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    /></svg
                  >{/if}
              </span>
              {EVENT_GROUP_LABELS[group]}
            </div>
          {/each}
          <div class="menu-foot">
            <button
              type="button"
              onclick={() => log.setFilters({ groups: [...EVENT_GROUPS] })}
              >Select all</button
            >
            <button type="button" onclick={() => log.setFilters({ groups: [] })}
              >Clear</button
            >
          </div>
        </div>
      {/if}
    </div>
    <span class="spacer"></span>
    {#if view !== undefined && !empty}
      <span class="count mono" data-count
        >{countText(view.total)} {view.total === 1 ? "event" : "events"}</span
      >
    {/if}
  </div>

  <div class="body">
    {#if log.newCount > 0}
      <div class="pill-wrap">
        <button
          type="button"
          class="new-pill"
          data-new-events={log.newCount}
          onclick={() => log.showNew()}
        >
          <IconArrowUp width="12" height="12" aria-hidden="true" />
          {log.newCount}
          {log.newCount === 1 ? "new event" : "new events"}
        </button>
      </div>
    {/if}
    {#if log.readState === "failed" && view === undefined}
      <p class="notice" role="alert">{log.detail}</p>
    {:else if view === undefined}
      <p class="quiet">Reading the event log…</p>
    {:else if empty}
      <div class="empty" data-empty>
        <h2>No events yet</h2>
        <p>
          Events appear here as soon as you start a goal or import the target's
          scope.
        </p>
      </div>
    {:else}
      {#if log.readState === "failed"}
        <p class="notice" role="alert">{log.detail}</p>
      {/if}
      <div class="grid" role="grid" aria-label="Event log">
        <div class="row head-row" role="row">
          <div role="columnheader">When</div>
          <div role="columnheader">Event</div>
          <div role="columnheader">Caused by</div>
          <div role="columnheader">About</div>
          <div role="columnheader">Details</div>
          <div></div>
        </div>
        {#if noMatch}
          <div class="no-match" data-no-match>
            <h2>No event matches</h2>
            <p>{noEventMatch(log.q, log.groups)}</p>
            <button
              type="button"
              class="clear"
              onclick={() => {
                typed = "";
                log.clearFilters();
              }}>Clear filters <kbd>Esc</kbd></button
            >
          </div>
        {:else}
          {#each lines as line (line.event.eventId)}
            {@const event = line.event}
            {@const open = log.expanded === event.eventId}
            {@const cause = causePlace(event)}
            {#if line.day !== undefined}
              <div class="day" role="row" data-day>
                <span role="gridcell">{line.day}</span>
              </div>
            {/if}
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <div
              class={[
                "row",
                "event",
                line.burst !== "single" && "burst",
                line.burst,
                open && "open",
              ]}
              role="row"
              tabindex="0"
              aria-expanded={open}
              data-event={event.eventId}
              data-kind={event.kind}
              onclick={() => log.toggle(event.eventId)}
              onkeydown={(key) => {
                if (key.target !== key.currentTarget) return;
                if (key.key === "Enter" || key.key === " ") {
                  key.preventDefault();
                  log.toggle(event.eventId);
                }
              }}
            >
              <div role="gridcell" class="time mono">
                {#if log.fresh.has(event.eventId)}<span
                    class="dot"
                    aria-label="new"
                    data-fresh
                  ></span>{/if}{clockTime(event.recordedAt)}
              </div>
              <div role="gridcell" class="label" title={event.kind}>
                {eventLabel(event.kind)}
              </div>
              <div role="gridcell" class="cause">
                {#if line.burst === "single" || line.burst === "first"}
                  {#if cause !== undefined}
                    <a
                      href={pathOf(cause)}
                      onclick={(click) => follow(cause, click)}
                      >{eventCauseWords(event.cause)}</a
                    >
                  {:else}
                    <span>{eventCauseWords(event.cause)}</span>
                  {/if}
                {/if}
              </div>
              <div role="gridcell" class="about">
                {#if aboutShown(event).goal && event.about.goal !== null}
                  {@const goal = goalPlace(event.about.goal.goalId)}
                  <span class="link"
                    ><span class="faint">goal</span><a
                      href={pathOf(goal)}
                      title={event.about.goal.title}
                      onclick={(click) => follow(goal, click)}
                      >{event.about.goal.title}</a
                    ></span
                  >
                {/if}
                {#if aboutShown(event).intent && event.about.intent !== null && event.about.goal !== null}
                  {@const intent = intentPlace(
                    event.about.goal.goalId,
                    event.about.intent.intentId,
                  )}
                  <span class="link"
                    ><span class="faint">intent</span><a
                      href={pathOf(intent)}
                      title={event.about.intent.question}
                      onclick={(click) => follow(intent, click)}
                      >{event.about.intent.question}</a
                    ></span
                  >
                {/if}
                {#if aboutShown(event).attempt && event.about.attempt !== null}
                  {@const attempt = attemptPlace(
                    event,
                    event.about.attempt.attemptId,
                  )}
                  <span class="link fixed"
                    ><a
                      href={pathOf(attempt)}
                      class="mono"
                      title={event.about.attempt.attemptId}
                      onclick={(click) => follow(attempt, click)}
                      >{shortAttemptId(event.about.attempt.attemptId)}</a
                    ></span
                  >
                {/if}
                {#if aboutShown(event).observation && event.about.observation !== null}
                  {@const observation = observationPlace(
                    event.about.observation.observationId,
                  )}
                  <span class="link fixed"
                    ><span class="faint">obs</span><a
                      href={pathOf(observation)}
                      class="mono"
                      onclick={(click) => follow(observation, click)}
                      >#{event.about.observation.sequence}</a
                    ></span
                  >
                {/if}
              </div>
              <div role="gridcell" class="chips">
                {#each event.chips.slice(0, 2) as chip, index (index)}
                  <span class="chip mono" title={chip}>{chip}</span>
                {/each}
                {#if event.chips.length > 2}
                  <span class="chip more mono">+{event.chips.length - 2}</span>
                {/if}
              </div>
              <div role="gridcell" class="chevron" aria-hidden="true">
                <IconAngleRight width="12" height="12" />
              </div>
            </div>
            {#if open}
              <div class="expanded" role="row" data-expanded={event.eventId}>
                <div role="gridcell">
                  <p class="raw mono">{event.kind}</p>
                  {#if event.pairs.length === 0}
                    <p class="faint">This event records nothing more.</p>
                  {:else}
                    <dl>
                      {#each event.pairs as pair (pair.key)}
                        <dt class="mono">{pair.key}</dt>
                        <dd class="mono">{pair.value}</dd>
                      {/each}
                    </dl>
                  {/if}
                </div>
              </div>
            {/if}
          {/each}
        {/if}
      </div>
      {#if !noMatch}
        <Pager
          page={view.page}
          pageSize={view.pageSize}
          total={view.total}
          shown={view.events.length}
          sizes={EVENT_PAGE_SIZES}
          onpage={(next) => log.setPage(next)}
          onsize={(size) => log.setFilters({ pageSize: size })}
        />
      {/if}
    {/if}
  </div>
</div>

<style>
  .page {
    position: relative;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .faint {
    color: var(--text-faint);
  }
  .head {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 6px;
    max-width: 720px;
    padding: 28px 40px 14px;
  }
  h1 {
    margin: 0;
    color: var(--text-base);
    font: 530 26px/32px var(--font-sans);
    letter-spacing: -0.01em;
  }
  .lead {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .filters {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    padding: 0 40px 14px;
  }
  .search {
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    width: 300px;
    height: 30px;
    padding: 0 4px 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-layer-01);
  }
  .search :global(.search-icon) {
    flex: none;
    color: var(--icon-muted);
  }
  .search input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
  }
  .search input::placeholder {
    color: var(--text-faint);
  }
  .search:focus-within {
    border-color: var(--border-focus);
  }
  kbd {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    min-width: 16px;
    height: 18px;
    padding: 0 4px;
    border: 1px solid var(--border-strong);
    border-radius: 4px;
    background: var(--bg-layer-01);
    color: var(--text-muted);
    font: 500 10px/16px var(--font-mono);
  }
  .kind {
    position: relative;
    flex: none;
  }
  .kind-trigger {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    box-sizing: border-box;
    height: 30px;
    padding: 0 9px 0 10px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    white-space: nowrap;
    cursor: pointer;
  }
  .kind-trigger:hover {
    background: var(--overlay-hover);
  }
  /* A checked filter fills the button, so a filtered log shows at a glance (E7). */
  .kind-trigger.filled {
    border-color: var(--border-strong);
    background: var(--bg-layer-02);
  }
  .trigger-label {
    color: var(--text-muted);
    font-weight: 400;
  }
  .kind-menu {
    position: absolute;
    top: 34px;
    left: 0;
    z-index: 20;
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    width: 220px;
    padding: 4px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    outline: none;
    background: var(--bg-layer-01);
    box-shadow: var(--elevation-floating);
  }
  .option {
    display: flex;
    align-items: center;
    gap: 10px;
    height: 30px;
    padding: 0 10px;
    border-radius: 5px;
    color: var(--text-base);
    font: 400 13px/18px var(--font-sans);
    cursor: pointer;
  }
  .option:hover,
  .option.active {
    background: var(--overlay-hover);
  }
  .box {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    width: 14px;
    height: 14px;
    border: 1px solid var(--border-strong);
    border-radius: 3px;
  }
  .box.on {
    border: 0;
    background: var(--bg-inverse);
    color: var(--bg-base);
  }
  .menu-foot {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-top: 4px;
    padding: 6px 4px 2px;
    border-top: 1px solid var(--border-muted);
  }
  .menu-foot button {
    height: 26px;
    padding: 0 8px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text-muted);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .menu-foot button:hover {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
  .spacer {
    flex: 1;
  }
  .count {
    flex: none;
    color: var(--text-muted);
    font-size: 12px;
    line-height: 16px;
    white-space: nowrap;
  }
  .body {
    position: relative;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    padding: 0 40px 20px;
  }
  .pill-wrap {
    position: absolute;
    top: 40px;
    left: 50%;
    z-index: 4;
    transform: translateX(-50%);
  }
  .new-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 12px;
    border: 1px solid var(--border-strong);
    border-radius: 14px;
    background: var(--bg-layer-02);
    box-shadow: var(--elevation-floating);
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .grid {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    /* The rows fold on the list's own width, not the window's: at 1024 px with the rail
       open the list is about 700 px, narrower than at 768 px with it closed. */
    container: rows / inline-size;
  }
  .row {
    position: relative;
    display: grid;
    grid-template-columns:
      84px 184px 156px minmax(0, 1fr) minmax(0, 270px)
      28px;
    align-items: center;
    min-height: 38px;
    border-bottom: 1px solid var(--border-muted);
  }
  .row > div {
    min-width: 0;
  }
  .head-row {
    height: 32px;
    min-height: 32px;
    border-bottom-color: var(--border-base);
  }
  .head-row > div {
    padding: 0 10px;
    color: var(--text-faint);
    font: 500 11px/16px var(--font-sans);
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .day {
    display: flex;
    align-items: center;
    gap: 10px;
    height: 30px;
    padding: 0 10px;
    border-bottom: 1px solid var(--border-muted);
    background: var(--bg-deep);
    color: var(--text-muted);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .event {
    cursor: pointer;
  }
  .event:hover {
    background: var(--overlay-hover);
  }
  .event:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: -2px;
  }
  .event.open {
    background: var(--bg-layer-01);
  }
  /* A burst (E4): rows drop to 30 px, a thin bar down the left ties them to the first. */
  .event.burst {
    min-height: 30px;
  }
  .event.burst::before {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 2px;
    width: 2px;
    background: var(--border-strong);
    content: "";
  }
  .event.burst.first::before {
    top: 12px;
    border-radius: 2px 2px 0 0;
  }
  .event.burst.last::before {
    bottom: 12px;
    border-radius: 0 0 2px 2px;
  }
  .time {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 10px;
    color: var(--text-muted);
    font-size: 12px;
    line-height: 16px;
  }
  .dot {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text-base);
    animation: fade 6s ease-in forwards;
  }
  @keyframes fade {
    0%,
    60% {
      opacity: 1;
    }
    100% {
      opacity: 0;
    }
  }
  .label {
    overflow: hidden;
    padding: 0 10px;
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cause {
    overflow: hidden;
    padding: 0 10px;
    color: var(--text-base);
    font: 400 12px/16px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  a {
    color: var(--text-base);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  a:hover {
    text-decoration-color: currentColor;
  }
  .about {
    display: flex;
    align-items: center;
    gap: 12px;
    overflow: hidden;
    padding: 0 10px;
  }
  .link {
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
    min-width: 0;
    overflow: hidden;
    max-width: 100%;
    font: 400 12px/16px var(--font-sans);
  }
  /* The goal and the intent share what the ids leave evenly, each up to its own length:
     shrinking by length squeezed a long goal title to "F…" beside its intent. */
  .link:not(.fixed) {
    flex: 1 1 0;
    max-width: max-content;
  }
  .link.fixed {
    flex: none;
  }
  .link .faint {
    flex: none;
    font-size: 11px;
  }
  .link a {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .chips {
    display: flex;
    align-items: center;
    gap: 4px;
    overflow: hidden;
    padding: 0 10px;
  }
  .chip {
    display: inline-flex;
    flex: none;
    align-items: center;
    max-width: 180px;
    height: 20px;
    padding: 0 6px;
    overflow: hidden;
    border-radius: 4px;
    background: var(--bg-layer-02);
    color: var(--text-base);
    font-size: 11px;
    line-height: 16px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .chip.more {
    color: var(--text-muted);
  }
  .chevron {
    display: flex;
    justify-content: center;
    color: var(--icon-muted);
    transition: transform var(--dur-hover);
  }
  .event.open .chevron {
    transform: rotate(90deg);
  }
  .expanded {
    padding: 8px 10px 12px 94px;
    border-bottom: 1px solid var(--border-muted);
    background: var(--bg-layer-01);
  }
  .raw {
    margin: 0 0 6px;
    color: var(--text-muted);
    font-size: 12px;
  }
  .expanded dl {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 2px 16px;
    margin: 0;
    font-size: 12px;
    line-height: 18px;
  }
  .expanded dt {
    color: var(--text-muted);
  }
  .expanded dd {
    margin: 0;
    color: var(--text-base);
    overflow-wrap: anywhere;
  }
  .expanded p {
    margin: 0;
    font-size: 12px;
  }
  .empty,
  .no-match {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    padding: 48px 10px;
  }
  .empty {
    align-items: center;
    text-align: center;
  }
  .empty h2,
  .no-match h2 {
    margin: 0;
    color: var(--text-base);
    font: 600 15px/22px var(--font-sans);
  }
  .empty p,
  .no-match p {
    margin: 0;
    color: var(--text-muted);
    font: 400 13px/19px var(--font-sans);
  }
  .clear {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 28px;
    margin-top: 6px;
    padding: 0 10px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .clear:hover {
    background: var(--overlay-hover);
  }
  .notice {
    margin: 0 0 12px;
    padding: 10px 12px;
    border: 1px solid var(--state-border-warning);
    border-radius: 6px;
    background: var(--state-bg-warning);
    color: var(--state-fg-warning);
    font-size: 13px;
  }
  .quiet {
    margin: 0;
    padding: 24px 10px;
    color: var(--text-muted);
    font-size: 13px;
  }

  /* A narrow window: the page keeps 24 px a side. */
  @media (max-width: 999px) {
    .head,
    .filters,
    .body {
      padding-right: 24px;
      padding-left: 24px;
    }
    .search {
      width: 100%;
    }
  }

  /* A list under 1000 px (E2: 768 px, 1024 px with the rail open or closed): each event becomes two
     lines. At 1024 px with the rail closed the list is about 944 px, where the wide row left About
     about 200 px and its links read "F.". */
  @container rows (max-width: 999px) {
    .head-row {
      display: none;
    }
    .row.event {
      grid-template-columns: 72px auto minmax(0, 1fr) 24px;
      grid-template-areas:
        "time label cause chevron"
        ". about about chevron"
        ". chips chips chevron";
      align-items: center;
      padding: 6px 0;
    }
    .time {
      grid-area: time;
    }
    .label {
      grid-area: label;
    }
    .cause {
      grid-area: cause;
      color: var(--text-muted);
    }
    .about {
      grid-area: about;
      flex-wrap: wrap;
      gap: 4px 12px;
    }
    .chips {
      grid-area: chips;
      padding-top: 4px;
    }
    .chips:empty {
      display: none;
    }
    .chevron {
      grid-area: chevron;
    }
    .expanded {
      padding-left: 82px;
    }
  }
</style>
