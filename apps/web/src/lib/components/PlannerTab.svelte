<script lang="ts">
  /**
   * The Planner tab (goal-loop slice 4a, A9 H3/H3b; A23): the open round, picked in a
   * dropdown that is also its heading; its agents in a row, and the chosen one's Transcript,
   * Drafts (or the main agent's Promoted view) and What it was given.
   *
   * **Read-only, by authority.** The planner can't be prompted: a round's messages are
   * assembled on the server from the goal's record and the stages before. What an operator
   * does here is start the next round with the chain in Settings, or stop the one running.
   *
   * **Every stage is a fresh session**, so there is no session grouping: each stage has its
   * own transcript, replayed from its harness session, and its own stored message (the
   * Briefing button). While a round runs the rounds and the open stage are re-read every
   * few seconds; a settled round is read once.
   *
   * **The open round is held** (round plannerdrop). It is `app.openRoundId`, in the address as
   * `?round=`: the newest when the tab is first opened, then only what the operator opens. A
   * newer round that runs meanwhile is a button in the row. Leaving the tab on the newest
   * round lets go of it, so that the tab opens on what is newest then.
   *
   * Worker stops are not stage output and have no row here yet: nothing stops a worker on
   * the planner's behalf until a later slice gives it that tool.
   *
   * **Two rows (A25).** The first has the round's heading with its menu, how the round stands
   * and the agent's reason in one line that the width cuts, Details, only the buttons that
   * apply, and the view switch. The second has the round's agents ({@link AgentStrip}). Details
   * float over the transcript ({@link RoundDetails}). What the operator must not miss — a round
   * that could not start, a refusal, a run nobody could check, an action that failed — has its
   * own full-width line under the rows.
   *
   * **Keyboard.** The view switch is an ARIA tablist with a roving tabindex: the arrows, Home
   * and End move the selection and focus together. The agents' row moves focus alone and Enter
   * selects. Stop round puts focus on Plan next once the round is stopped, or on the round's
   * heading when Plan next is not offered — never the page.
   * Not yet: the T9 opening preview.
   */
  import When from "./When.svelte";
  import RoundPicker from "./RoundPicker.svelte";
  import {
    STAGE_BUTLER_STOPPED,
    goalNeverStarted,
    isSideQuest,
    isWithdrawal,
    STAGE_BUTLER_PAUSED_GOAL,
    stageNotNeeded,
  } from "@bit/contracts";
  import { onDestroy, tick, untrack } from "svelte";

  import { IconAngleDown, IconPlay, IconWarning } from "../icons";
  import AgentStrip from "./AgentStrip.svelte";
  import Button from "./Button.svelte";
  import ConfirmAction from "./ConfirmAction.svelte";
  import ChatShell from "./ChatShell.svelte";
  import CopyButton from "./CopyButton.svelte";
  import { readOnlyChat, readOnlyGroups } from "../readOnlyConversation";
  import { workersText } from "../goalFormat";
  import { closedInRound } from "../intentText";
  import { replyText } from "../chatShell";
  import { plainRefs } from "../refText";
  import RoundDetails, { hasRoundDetails } from "./RoundDetails.svelte";
  import ViewMenu from "./ViewMenu.svelte";
  import {
    PlannerView,
    challengerName,
    checkNote,
    defaultStage,
    plansRound,
    promotedChip,
    roundCheckLine,
    roundLead,
    shownStages,
    stageLabel,
    stagePanels,
    type StagePanel,
  } from "../plannerView.svelte";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  const view = new PlannerView(() => app);
  const number = new Intl.NumberFormat();
  /** How often a running round and its open stage are re-read. */
  const REFRESH_MS = 2500;
  let goal = $derived(app.openGoalView);
  let inFlight = $derived(app.openGoalRunningRound);
  let rounds = $derived(
    app.planRoundsGoalId === app.openGoalId ? app.planRounds : [],
  );
  /** The round in the address; undefined while it is read for, or if the goal has none such. */
  let selected = $derived(
    app.openRoundId === ""
      ? rounds[0]
      : rounds.find((round) => round.roundId === app.openRoundId),
  );
  /** The goal has older rounds than were read. */
  let more = $derived(app.planRoundsTotal > rounds.length);
  /** The address names a round this goal does not have. */
  let unknown = $derived(
    rounds.length > 0 &&
      selected === undefined &&
      (!more || app.planRoundsState === "ready"),
  );
  /** A round that started after the open one and still runs: a button in the row. */
  let newerRunning = $derived(
    rounds.find(
      (round) =>
        round.status === "running" &&
        (selected === undefined || round.number > selected.number),
    ),
  );
  let anyRunning = $derived(rounds.some((round) => round.status === "running"));

  /** Holds the newest round once the tab has it, so that a later one does not take over. */
  $effect(() => {
    const newest = rounds[0]?.roundId;
    if (newest !== undefined) {
      if (app.openRoundId === "") app.openRoundId = newest;
    } else if (
      app.planRoundsGoalId === app.openGoalId &&
      app.planRoundsState === "ready"
    )
      app.openRoundId = "";
  });

  onDestroy(() => {
    if (app.openRoundId === rounds[0]?.roundId) app.openRoundId = "";
  });

  let allStages = $derived(selected?.stages ?? []);
  /** The agents drawn: one for a refusal shows once there is one (fallback1). */
  let stages = $derived(shownStages(allStages));
  let lead = $derived(selected === undefined ? undefined : roundLead(selected));
  /** The agent's reason as one line, its ids as short names; the width cuts it. */
  let reason = $derived(
    plainRefs(app, selected?.dispositionRationale ?? "", app.openGoalId)
      .replace(/\s+/gu, " ")
      .trim(),
  );
  /** The round whose details are open; another round starts with them closed. */
  let detailsOf = $state("");
  let detailsOpen = $derived(
    selected !== undefined &&
      detailsOf === selected.roundId &&
      hasRoundDetails(selected, app.yolo.decisions),
  );
  let detailsButton: HTMLButtonElement | undefined = $state();
  let detailsPanel: HTMLElement | undefined = $state();
  /** Plan next: on a running goal, with no round running. */
  let planOffered = $derived(
    goal?.status === "running" &&
      ((inFlight === undefined && !anyRunning) || app.planStarting),
  );
  let checkLine = $derived(
    selected === undefined ? "" : roundCheckLine(selected),
  );
  /**
   * Stop butler (ST3c, B): offered on the selected round while it runs here and its butler
   * stage is running. Stop round is unchanged beside it.
   */
  let butlerRunning = $derived(
    selected !== undefined &&
      inFlight?.roundId === selected.roundId &&
      stages.some(
        (each) => each.kind === "butler" && each.status === "running",
      ),
  );
  /** The round whose butler the open confirmation is about. */
  let confirmButlerStop = $state("");
  const stopButler = async (roundId: string): Promise<void> => {
    await app.stopButler(roundId);
    confirmButlerStop = "";
    await focusRescue();
  };
  let stage = $derived(
    stages.find((each) => each.stage === view.stage) ?? defaultStage(stages),
  );
  let live = $derived(selected?.status === "running");
  let panels = $derived<readonly StagePanel[]>(stagePanels(stage));
  let panel = $derived(panels.includes(view.panel) ? view.panel : "transcript");
  let roundDrafts = $derived(
    view.drafts?.key === selected?.roundId && view.drafts?.state === "ready"
      ? view.drafts.value
      : undefined,
  );
  let stageDrafts = $derived(
    roundDrafts?.drafts.filter((draft) => draft.stage === stage?.stage) ?? [],
  );
  let stageKey = $derived(
    selected === undefined || stage === undefined
      ? ""
      : `${selected.roundId}:${String(stage.stage)}`,
  );

  /** While anything runs, the rounds are re-read so the strip and stepper move. */
  $effect(() => {
    const goalId = app.openGoalId;
    if (!anyRunning && inFlight === undefined) return;
    const timer = setInterval(() => {
      void app.loadPlanRounds(goalId);
      void app.loadRunningRounds();
    }, REFRESH_MS);
    return () => {
      clearInterval(timer);
    };
  });

  /** The open panel's data, for the selected round and stage; re-read while it runs. */
  $effect(() => {
    const roundId = selected?.roundId;
    const number = stage?.stage;
    const open = panel;
    const running = live;
    if (roundId === undefined || number === undefined) return;
    const read = () =>
      untrack(() => {
        void view.loadDrafts(roundId);
        if (open === "briefing") void view.loadBriefing(roundId, number);
        if (open === "transcript") void view.loadNarration(roundId, number);
      });
    read();
    if (!running) return;
    const timer = setInterval(read, REFRESH_MS);
    return () => {
      clearInterval(timer);
    };
  });

  const panelLabel = (each: StagePanel): string => {
    switch (each) {
      case "transcript":
        return "Transcript";
      case "drafts":
        return `Drafts · ${String(stageDrafts.length)}`;
      case "promoted":
        return `Promoted · ${String(roundDrafts?.promoted.length ?? 0)}`;
      case "briefing":
        return "What it was given";
    }
  };

  /** Where an arrow key, Home or End moves a tablist's selection to; `undefined` for others. */
  const tabTarget = (
    key: string,
    at: number,
    count: number,
  ): number | undefined => {
    if (count === 0) return undefined;
    switch (key) {
      case "ArrowRight":
        return (at + 1) % count;
      case "ArrowLeft":
        return (at - 1 + count) % count;
      case "Home":
        return 0;
      case "End":
        return count - 1;
      default:
        return undefined;
    }
  };
  const onPanelKey = (event: KeyboardEvent): void => {
    const to = tabTarget(event.key, panels.indexOf(panel), panels.length);
    const next = to === undefined ? undefined : panels[to];
    if (next === undefined) return;
    event.preventDefault();
    view.panel = next;
    void tick().then(() =>
      document.getElementById(`stage-tab-${next}`)?.focus(),
    );
  };

  let row: HTMLElement | undefined = $state();
  let section: HTMLElement | undefined = $state();
  let picker: { focus: () => void } | undefined = $state();
  let runningPill: HTMLButtonElement | undefined = $state();

  const planButton = (): HTMLButtonElement | null | undefined =>
    row?.querySelector<HTMLButtonElement>(".plan-next button:not(:disabled)");
  /** The open round's heading; without one, whatever the row has. */
  const focusHeading = (): void => {
    if (picker !== undefined) picker.focus();
    else (planButton() ?? section)?.focus();
  };

  /** Focus that fell to the page goes to the heading. */
  const focusRescue = async (): Promise<void> => {
    await tick();
    if (document.activeElement === document.body) focusHeading();
  };

  /** Opens a round from the row, with focus on its heading when the control is gone. */
  const openFromRow = async (roundId: string): Promise<void> => {
    app.openRound(roundId);
    await tick();
    focusHeading();
  };

  let readingOlder = $state(false);
  const readOlder = async (): Promise<void> => {
    if (readingOlder) return;
    readingOlder = true;
    try {
      await app.showOlderRounds();
    } finally {
      readingOlder = false;
    }
  };
  /** Reads the rounds once more after a read that failed. */
  let retrying = $state(false);
  const retry = async (): Promise<void> => {
    if (retrying) return;
    retrying = true;
    void app.loadRunningRounds();
    await app.loadPlanRounds(app.openGoalId);
    retrying = false;
  };

  /**
   * Plan next, then focus on the new round's heading (fix 2, L-a): the button disables
   * itself while the round opens, which drops focus to the page. A refused start leaves no
   * new round, so focus goes back to Plan next, by its refusal.
   */
  const planNext = async (): Promise<void> => {
    const goalId = app.openGoalId;
    const before = app.planRounds[0]?.roundId;
    await app.plan();
    if (app.openGoalId !== goalId || app.openGoalTab !== "planner") return;
    const newest = app.planRounds[0];
    if (newest !== undefined && newest.roundId !== before) {
      await openFromRow(newest.roundId);
      return;
    }
    await tick();
    (planButton() ?? section)?.focus();
  };

  /**
   * A control that goes away under the operator's focus — "Round 15 running" when it settles,
   * Stop round when the round ends by itself, Plan next when a round starts — leaves it
   * on the round's heading, never on the page.
   */
  $effect.pre(() => {
    void [
      newerRunning?.roundId,
      butlerRunning,
      stage?.stage,
      inFlight?.roundId,
      planOffered,
      detailsOpen,
      unknown,
      app.planRoundsDetail,
    ];
    untrack(() => {
      const active = document.activeElement;
      if (active === null || section?.contains(active) !== true) return;
      if (active === section) return;
      // Plan next goes when a round starts elsewhere: on to that round's button (4c).
      const planned = active.closest(".plan-next") !== null;
      void tick().then(() => {
        if (active.isConnected || document.activeElement !== document.body)
          return;
        if (planned && runningPill !== undefined) runningPill.focus();
        else focusHeading();
      });
    });
  });

  /** Stop round, then focus on Plan next, or the round's heading (M1). */
  const stop = async (roundId: string): Promise<void> => {
    await app.stopRound(roundId);
    await tick();
    (planButton() ?? picker)?.focus();
  };

  /**
   * The open stage's transcript as `ChatShell` draws it (bug-forge C2, A9 H3): the stage's
   * replay, read again every few seconds while it runs, cut into the chat's turns. No
   * composer: the planner can't be prompted.
   */
  /**
   * What a stage with nothing to show says (bug-forge C2 fix 1, L3): short,
   * and never the harness's "From Pi, which may delete it…" note, which C1 took out of the
   * chats. A running stage is read again every few seconds, so it says only that nothing
   * has come yet; a finished one that narrated nothing says so in one line. A session that
   * is gone or was never held keeps the server's sentence, which is all it has to show.
   */
  let stageEmpty = $derived.by((): string => {
    const narration =
      view.narration?.key === stageKey && view.narration.state === "ready"
        ? view.narration.value
        : undefined;
    if (narration === undefined) return "Reading its transcript…";
    if (stage?.status === "running") return "Nothing yet.";
    return narration.source === "harness"
      ? "This stage narrated nothing that can be shown."
      : narration.note;
  });

  const stageChat = readOnlyChat({
    label: "The stage's transcript",
    empty: () => stageEmpty,
    groups: () => {
      const narration =
        view.narration?.key === stageKey && view.narration.state === "ready"
          ? view.narration.value
          : undefined;
      return readOnlyGroups({
        replay:
          narration === undefined
            ? undefined
            : {
                view: {
                  source: narration.source,
                  // No note over its words, and
                  // none over a running stage's (fix 1, L3).
                  note:
                    narration.source === "harness" ||
                    stage?.status === "running"
                      ? ""
                      : narration.note,
                  truncated: narration.truncated,
                  items: narration.items,
                  queued: [],
                  question: null,
                  at: Date.now(),
                  continuation: "fresh",
                },
                floor: 0,
              },
        live: [],
        conversationId: stageKey,
        routeOf: () => null,
        working: stage?.status === "running",
        agent: "planner",
      });
    },
    turn: () => ({
      working: stage?.status === "running",
      background: false,
      stopping: false,
    }),
    words: {
      working: "The stage is working.",
      copyReply: "Copy the stage's reply",
      stopTurn: "",
      stopBackground: "",
      messageLabel: "",
      sendLabel: "",
      sendTitle: "",
      sendQueuedTitle: "",
      countTitle: "",
      questionsAsked: (count: number) =>
        count === 1
          ? "The stage asks a question"
          : `The stage asks ${String(count)} questions`,
    },
    // Not drawn: the agent and what it ran on are in its details (A25).
    footer: () => ({ agent: "" }),
  });

  /**
   * Whether the stage's thread has nothing to draw (bug-forge C2 fix 2, N4): no turns, or
   * only a group with no rows and no message — what a harness that holds nothing yet
   * answers with. Its one short line is said then, not an empty thread.
   */
  let stageNothing = $derived(
    stageChat.groups.every(
      (group) => group.rows.length === 0 && group.subject.message === null,
    ),
  );
  const closeDetails = (): void => {
    detailsOf = "";
    detailsButton?.focus();
  };
</script>

<svelte:window
  onpointerdown={(event) => {
    if (!detailsOpen || !(event.target instanceof Node)) return;
    if (detailsPanel?.contains(event.target) === true) return;
    if (detailsButton?.contains(event.target) === true) return;
    detailsOf = "";
  }}
  onkeydown={(event) => {
    // Not one that closed a menu or an agent's details over them.
    if (event.key !== "Escape" || !detailsOpen || event.defaultPrevented)
      return;
    event.preventDefault();
    closeDetails();
  }}
/>

<section
  class="planner"
  aria-labelledby="planner-heading"
  tabindex="-1"
  bind:this={section}
>
  <h2 id="planner-heading" class="sr-only">Planner</h2>

  {#if rounds.length === 0 && app.planRoundsState !== "ready" && app.planRoundsDetail === ""}
    <!-- The shape of a round, so nothing jumps when it arrives (R14). -->
    <div
      class="skeleton"
      role="status"
      aria-label="Reading this goal's rounds…"
    >
      <div class="bones">
        <span style:width="190px"></span>
        <span style:width="320px"></span>
        <span style:width="230px" style:margin-left="auto"></span>
      </div>
      <div class="bones agents">
        <span style:width="70px"></span>
        <span style:width="100px"></span>
        <span style:width="90px"></span>
      </div>
      <span class="bone" style:width="80%"></span>
      <span class="bone" style:width="60%"></span>
    </div>
  {:else}
    {#if rounds.length > 0 || planOffered}
      <div class="toolbar" bind:this={row}>
        {#if rounds.length > 0}
          <RoundPicker
            bind:this={picker}
            {app}
            {rounds}
            {selected}
            {more}
            {readingOlder}
            onolder={readOlder}
            onpick={(roundId) => {
              app.openRound(roundId);
            }}
          />
        {/if}
        {#if selected !== undefined && lead !== undefined}
          {@const roundId = selected.roundId}
          <p class="round-standing" data-part="round-standing">
            <span class="round-lead">{lead.lead}</span>
            {lead.facts}
            {reason}
          </p>
          {#if hasRoundDetails(selected, app.yolo.decisions)}
            <button
              type="button"
              class="details-button"
              bind:this={detailsButton}
              aria-expanded={detailsOpen}
              aria-controls={detailsOpen ? "round-details" : undefined}
              onclick={() => {
                detailsOf = detailsOpen ? "" : roundId;
              }}
              >Details<IconAngleDown
                width="11"
                height="11"
                aria-hidden="true"
              /></button
            >
          {/if}
        {/if}
        {#if planOffered}
          <span class="plan-next">
            <Button
              variant="primary"
              size="sm"
              loading={app.planStarting}
              title="Uses the planner chain in Settings"
              onclick={() => void planNext()}
            >
              <span class="with-icon"
                ><IconPlay
                  width="10"
                  height="10"
                  aria-hidden="true"
                />{app.planStarting ? "Opening a round…" : "Plan next"}</span
              >
            </Button>
          </span>
        {/if}
        {#if newerRunning !== undefined}
          {@const running = newerRunning}
          <button
            type="button"
            class="running-pill"
            bind:this={runningPill}
            aria-label="Round {running.number} running, open it"
            onclick={() => void openFromRow(running.roundId)}
          >
            <span class="live-dot" aria-hidden="true"></span>Round {running.number}
            running
          </button>
        {/if}
        {#if selected !== undefined && inFlight?.roundId === selected.roundId}
          {@const roundId = selected.roundId}
          <span class="stop-round">
            {#if butlerRunning}
              <Button
                variant="outline"
                size="sm"
                ariaLabel={`Stop the butler of round ${String(selected.number)}`}
                loading={app.butlerStopping === roundId}
                onclick={() => {
                  app.butlerStopDetail = "";
                  confirmButlerStop = roundId;
                }}
              >
                <span class="with-icon"
                  ><span class="stop-glyph" aria-hidden="true"></span>Stop
                  butler</span
                >
              </Button>
            {/if}
            <Button
              variant="outline"
              size="sm"
              ariaLabel={`Stop round ${String(selected.number)}`}
              loading={app.roundStopping === roundId}
              onclick={() => void stop(roundId)}
            >
              <span class="with-icon"
                ><span class="stop-glyph" aria-hidden="true"></span>Stop round</span
              >
            </Button>
          </span>
        {/if}
        {#if stage !== undefined}
          <div
            class="stage-tabs"
            role="tablist"
            aria-label="View"
            tabindex="-1"
            onkeydown={onPanelKey}
          >
            {#each panels as each (each)}
              <button
                type="button"
                role="tab"
                id="stage-tab-{each}"
                aria-selected={panel === each}
                aria-controls="stage-panel"
                tabindex={panel === each ? 0 : -1}
                class={["tab", panel === each && "selected"]}
                onclick={() => {
                  view.panel = each;
                }}>{panelLabel(each)}</button
              >
            {/each}
          </div>
        {/if}
      </div>
    {/if}

    {#if selected !== undefined && stage !== undefined}
      {#key selected.roundId}
        <AgentStrip
          {stages}
          selected={stage}
          harnesses={app.harnesses}
          {live}
          onpick={(each) => {
            view.pickStage(each);
          }}
        >
          <ViewMenu
            views={panels.map((each) => ({
              id: each,
              label: panelLabel(each),
            }))}
            view={panel}
            onpick={(each) => {
              view.panel = each;
            }}
          />
        </AgentStrip>
      {/key}
    {/if}

    <div class="body">
      {#if selected !== undefined && detailsOpen}
        <!-- Over the transcript, which keeps its place and its scroll position. -->
        <section
          id="round-details"
          class="round-details"
          aria-label="Round details"
          bind:this={detailsPanel}
        >
          <RoundDetails {app} round={selected} />
        </section>
      {/if}

      <!--
        What is not to be missed, each on its own line and never only in the details: an
        action that failed first, then why a round did not start, then the open round's.
      -->
      {#if app.roundStopDetail !== ""}
        <div class="refusal failed" role="alert">
          <IconWarning width="13" height="13" aria-hidden="true" />
          <span>{app.roundStopDetail}</span>
        </div>
      {/if}
      {#if app.butlerStopDetail !== ""}
        <div class="refusal failed" role="alert">
          <IconWarning width="13" height="13" aria-hidden="true" />
          <span>{app.butlerStopDetail}</span>
        </div>
      {/if}
      {#if app.planRoundsDetail !== "" && rounds.length > 0}
        <!-- The rounds on screen stay: only the news could not be read. -->
        <div class="refusal failed" role="alert">
          <IconWarning width="13" height="13" aria-hidden="true" />
          <span
            ><strong>Rounds could not be read</strong>
            {app.planRoundsDetail} A round may still be running.</span
          >
          {@render tryAgain()}
        </div>
      {/if}
      {#if app.planDetail !== ""}
        <div class="refusal" role="alert">
          <IconWarning width="13" height="13" aria-hidden="true" />
          <span>
            {app.planDetail}
            {#if app.planRefusalSize !== undefined && app.planRefusalCeiling !== undefined}
              The briefing is {number.format(app.planRefusalSize)} characters, over
              the
              {number.format(app.planRefusalCeiling)}-character ceiling. No
              round was opened: a planner is never given a shortened briefing.
            {/if}
          </span>
          {#if app.planRefusalSize === undefined}{@render openSettings()}{/if}
        </div>
      {/if}
      {#if app.planLoopRefusal !== undefined}
        <!-- A round Plan automatically could not start (goal port B1): said by name, retried on the next check. -->
        <div class="refusal loop-refusal" role="status">
          <IconWarning width="13" height="13" aria-hidden="true" />
          <span>
            Plan automatically could not start a round
            <When at={app.planLoopRefusal.at} />: {app.planLoopRefusal.detail.replace(
              /[.\s]+$/u,
              "",
            )}. It tries again on its next check.
          </span>
          {@render openSettings()}
        </div>
      {/if}
      {#if selected !== undefined && checkLine !== ""}
        <!-- A planning agent was refused, or nobody could say (round fallback1). -->
        <div class="refusal" role="note">
          <IconWarning width="13" height="13" aria-hidden="true" />
          <span data-part="round-check">
            {checkLine}
            {#if selected.stopped !== null}
              {stageLabel(selected.stopped)}: “{selected.stopped.words}”
            {/if}
          </span>
        </div>
      {/if}

      {#if rounds.length === 0 && app.planRoundsDetail !== ""}
        <div class="empty" role="alert">
          <p class="empty-title">Rounds could not be read</p>
          <p class="empty-line">
            {app.planRoundsDetail} A round may still be running.
          </p>
          {@render tryAgain()}
        </div>
      {:else if rounds.length === 0}
        <div class="empty">
          <p class="empty-title">No rounds yet</p>
          <p class="empty-line">
            {#if goal === undefined || goal.status === "running"}
              A round reads what is known so far and proposes intents. Plan next
              starts the first one.
            {:else if goalNeverStarted(goal)}
              This goal has not started: it opens no rounds until you start it.
            {:else if goal.status === "paused"}
              This goal is paused: it starts no new rounds until it is resumed.
            {:else}
              This goal is finished, so no further rounds are opened on it.
            {/if}
          </p>
        </div>
      {:else if unknown}
        <div class="empty" role="status">
          <p class="empty-title">This goal has no such round</p>
          <p class="empty-line">
            The address names <code>{app.openRoundId}</code>, which is not one
            of this goal's rounds.
          </p>
          <button
            type="button"
            class="try-again"
            onclick={() => {
              const newest = rounds[0];
              if (newest !== undefined) void openFromRow(newest.roundId);
            }}>Open the newest round</button
          >
        </div>
      {:else if selected === undefined}
        <p class="hint pad" role="status">Reading older rounds…</p>
      {:else if stages.length === 0}
        <p class="hint pad">
          This round ran before the planner chain: its main agent was its only
          stage, and its prose is the harness's (the goal's older rounds keep
          only their conclusion and the intents they added).
        </p>
      {:else}
        {#if confirmButlerStop === selected.roundId}
          {@const roundId = selected.roundId}
          <ConfirmAction
            title="Stop the butler?"
            confirmLabel="Stop butler"
            workingLabel="Stopping…"
            working={app.butlerStopping === roundId}
            onconfirm={() => void stopButler(roundId)}
            oncancel={() => {
              confirmButlerStop = "";
              // Its button is gone when the butler ended meanwhile.
              void focusRescue();
            }}
          >
            {#snippet body()}
              <p class="confirm-line">
                The round goes on to its planners; your notes wait for the next
                round's butler.
              </p>
            {/snippet}
          </ConfirmAction>
        {/if}

        {#if stage !== undefined}
          <div
            id="stage-panel"
            class="panel"
            role="tabpanel"
            aria-labelledby="stage-tab-{panel}"
          >
            {#if panel === "transcript"}
              {@const note = checkNote(stage, live)}
              <!--
                The stage's session in the chat's look (bug-forge C2, A9 H3): the same thread,
                tool rows and thinking as the goal chat and the attempt page, read-only. What
                the agent was given and its brief are in its details, in the row above.
              -->
              {#if stage.failure === STAGE_BUTLER_PAUSED_GOAL}
                <p class="not-needed" role="status">
                  Not run this round: its butler paused the goal.
                </p>
              {:else if stageNotNeeded(stage)}
                <!-- A butler with an empty inbox (ST3b-1): skipped, and nothing failed. -->
                <p class="not-needed" role="status">
                  Not run this round: no worker of this goal was running and no
                  note of yours was waiting. The round went straight to its
                  chain.
                </p>
              {:else if stage.kind === "butler" && stage.status === "interrupted" && stage.failure === STAGE_BUTLER_STOPPED}
                <!-- Stop butler (ST3c, B): the stage ended, the round did not. -->
                <p class="skipped" role="status">
                  Stopped with Stop butler. The round went on to its planners;
                  the notes wait for the next round's butler.
                </p>
              {:else if stage.kind === "evaluator" && stage.status === "skipped"}
                <p class="skipped" role="status">
                  No answer: {(stage.failure ?? "it failed").replace(
                    /\.+$/,
                    "",
                  )}. What the agent recorded stands, not checked.
                </p>
              {:else if plansRound(stage) && note !== undefined}
                <div class="check-note" role="status" data-part="check-note">
                  <p class="skipped">{note.line}</p>
                  {#if note.quote !== ""}<p class="hint">
                      It wrote: “{note.quote}”
                    </p>{/if}
                  {#if note.end !== ""}<p class="hint">{note.end}</p>{/if}
                </div>
              {:else if stage.status === "skipped" && stage.failure !== null}
                <p class="skipped" role="status">
                  Skipped: {stage.failure.replace(/\.+$/, "")}. {stage.kind ===
                  "butler"
                    ? "The round carried on with its chain; what the butler did not finish waits for the next round."
                    : stage.kind === "fallback"
                      ? "The main agent was refused, so no agent planned this round to its end."
                      : "The chain carried on."}
                </p>
              {/if}
              {#if view.narration?.key === stageKey && view.narration.state === "failed"}
                <p class="error">{view.narration.detail}</p>
              {:else if stageNothing}
                <!-- Nothing to show yet, or nothing at all: one short line (fix 1, L3), not
                     the shell's empty heading. A butler with nothing to do has said so above. -->
                {#if !stageNotNeeded(stage)}
                  <p class="hint stage-empty" role="status">{stageEmpty}</p>
                {/if}
              {:else}
                <div class="stage-thread">
                  <ChatShell
                    session={stageChat}
                    id="stage-transcript"
                    rootClass="stage-chat"
                  >
                    <!-- No operator message heads it, and no seam: it is the whole session. -->
                    {#snippet separator()}{/snippet}
                    {#snippet footer(group)}
                      {@const words = replyText(group)}
                      {#if !group.subject.working && words !== ""}
                        <div class="reply-foot">
                          <CopyButton
                            text={words}
                            label="Copy the stage's reply"
                          />
                        </div>
                      {/if}
                    {/snippet}
                  </ChatShell>
                </div>
              {/if}
            {:else if panel === "drafts"}
              {#if roundDrafts === undefined}
                <p class="hint" role="status">
                  {view.drafts?.state === "failed"
                    ? view.drafts.detail
                    : "Reading this round's drafts…"}
                </p>
              {:else if stageDrafts.length === 0}
                <p class="hint">
                  {stage.status === "done"
                    ? "This stage saved no drafts: it found nothing new."
                    : "No drafts saved by this stage."}
                </p>
              {:else}
                <ol class="drafts">
                  {#each stageDrafts as draft (draft.draftId)}
                    {@const became = roundDrafts.promoted.find(
                      (intent) => intent.intentId === draft.intentId,
                    )}
                    <li class="draft">
                      <p class="thesis">{draft.thesis}</p>
                      <dl class="facts">
                        <dt>Conditions</dt>
                        <dd>{draft.conditions}</dd>
                        <dt>Requests</dt>
                        <dd>{draft.requests}</dd>
                        <dt>Why new</dt>
                        <dd>{draft.whyNew}</dd>
                        {#if draft.sideQuestWhy !== undefined}
                          <!-- Saved as a side-quest (F8b fix 1): promoted, it is proposed. -->
                          <dt>Side-quest</dt>
                          <dd data-draft-side-quest>{draft.sideQuestWhy}</dd>
                        {/if}
                        {#each draft.suggestions as suggestion (suggestion.suggestionId)}
                          <dt>{challengerName(suggestion.stage, stages)}</dt>
                          <dd>Suggests: {suggestion.text}</dd>
                        {/each}
                      </dl>
                      <p class="outcome">
                        <span class="author"
                          >{challengerName(draft.stage, stages)}</span
                        >
                        · {became === undefined
                          ? selected.status === "running"
                            ? "Waiting for the main agent."
                            : "Not promoted."
                          : promotedChip(became)}
                      </p>
                    </li>
                  {/each}
                </ol>
              {/if}
            {:else if panel === "promoted"}
              <p class="hint">
                What the main agent{stages.some(
                  (each) => each.kind === "fallback",
                )
                  ? " and its fallback"
                  : ""} did with every stage's drafts: it promotes the round, decides
                for each intent whether it needs your approval and which worker runs
                it, and closes a draft that attempts already in the graph answer.
              </p>
              {#if roundDrafts === undefined}
                <p class="hint" role="status">
                  {view.drafts?.state === "failed"
                    ? view.drafts.detail
                    : "Reading what it promoted…"}
                </p>
              {:else if roundDrafts.promoted.length === 0}
                <p class="hint">Nothing was promoted or closed.</p>
              {:else}
                <ol class="drafts">
                  {#each roundDrafts.promoted as intent (intent.intentId)}
                    {@const draft = roundDrafts.drafts.find(
                      (each) => each.draftId === intent.promotion?.draftId,
                    )}
                    <li class="draft">
                      <div class="promoted-head">
                        <p class="thesis">{intent.question}</p>
                        <span
                          class={[
                            "chip",
                            intent.status === "proposed" && "approval",
                            intent.status === "closed_by_planner" && "closed",
                          ]}>{promotedChip(intent)}</span
                        >
                      </div>
                      <dl class="facts">
                        {#if draft !== undefined}
                          <dt>{challengerName(draft.stage, stages)}</dt>
                          <dd>Drafted it: {draft.thesis}</dd>
                        {/if}
                        <dt>Main agent</dt>
                        <dd>
                          {intent.promotion?.note ??
                            (isSideQuest(intent)
                              ? "Proposed it as a side-quest."
                              : draft === undefined
                                ? "Wrote it itself."
                                : "Promoted it.")}
                          {#if isSideQuest(intent)}
                            <!-- Its why, not an approval reason (F8b fix 1, RV-L4). -->
                            Why: {intent.promotion?.approvalReason ?? ""}
                          {:else if intent.status === "proposed" && intent.promotion?.approvalReason != null}
                            Needs your approval: {intent.promotion.approvalReason.replace(
                              /[.\s]+$/,
                              "",
                            )}.
                          {/if}
                          {#if intent.workers.length > 0}
                            Worker: {workersText(
                              intent.workers,
                              app.harnesses,
                            )}.
                          {/if}
                        </dd>
                        {#if intent.closure !== null && isWithdrawal(intent.closure)}
                          <!-- Withdrawn, by this round or a later one (round intentorder);
                               reopened since, it is an open intent like any other. -->
                          {#if intent.status === "closed_by_planner"}
                            <dt>Withdrawn</dt>
                            <dd>
                              Before it started{closedInRound(
                                intent,
                                app.planRounds,
                              )}: {intent.closure.reason} Not a test result — you
                              can reopen it on the Intents tab.
                            </dd>
                          {/if}
                        {:else if intent.closure !== null}
                          <dt>Cites</dt>
                          <dd>
                            {intent.closure.attemptIds
                              .map((id) => `Attempt ${id}`)
                              .join(", ")} · under: {intent.closure.conditions}.
                            My call, not a test result — you can reopen it on
                            the Intents tab.
                          </dd>
                        {/if}
                      </dl>
                    </li>
                  {/each}
                </ol>
              {/if}
            {:else if panel === "briefing"}
              {#if view.briefing?.key === stageKey && view.briefing.state === "ready"}
                {#if view.briefing.value.text === ""}
                  <p class="hint">
                    {stage.kind === "butler" && stageNotNeeded(stage)
                      ? "Nothing was sent: the butler had nothing to do, so no session was started."
                      : "Nothing was sent to this stage: it never started."}
                  </p>
                {:else}
                  <div class="briefing-bar">
                    <span class="hint"
                      >Exactly what this stage was sent, stored when it ran ·
                      {number.format(view.briefing.value.chars)} characters</span
                    >
                    <CopyButton
                      text={view.briefing.value.text}
                      label="Copy what it was given"
                    />
                  </div>
                  <pre class="briefing">{view.briefing.value.text}</pre>
                {/if}
              {:else if view.briefing?.key === stageKey && view.briefing.state === "failed"}
                <p class="error">{view.briefing.detail}</p>
              {:else}
                <p class="hint" role="status">Reading what it was given…</p>
              {/if}
            {/if}
          </div>
        {/if}
      {/if}
    </div>
  {/if}
</section>

{#snippet tryAgain()}
  <button
    type="button"
    class="try-again"
    aria-disabled={retrying}
    onclick={() => void retry()}>{retrying ? "Reading…" : "Try again"}</button
  >
{/snippet}
{#snippet openSettings()}
  <button
    type="button"
    class="open-settings"
    onclick={() => {
      app.showGoalTab("settings");
    }}>Open Settings</button
  >
{/snippet}

<style>
  /*
   * Two rows of 40 and 32 px, and the rest is the panel's, which scrolls. The goal page
   * gives this tab the whole of its body (Goal.svelte's `flush` panel). What fits the rows
   * depends on the tab's own width, with or without the rail beside it: hence a container.
   */
  .planner {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    outline: none;
    container: planner / inline-size;
  }
  .with-icon {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .stop-glyph {
    width: 8px;
    height: 8px;
    border: 1.5px solid currentColor;
    border-radius: 2px;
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
  }
  .hint {
    font-size: 12px;
    line-height: var(--lh-compact);
    color: var(--text-muted);
  }
  .error {
    font-size: 12px;
    color: var(--state-fg-danger);
  }
  .tab:focus-visible,
  .details-button:focus-visible,
  .running-pill:focus-visible,
  .open-settings:focus-visible,
  .try-again:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .live-dot {
    flex: none;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--running-fg);
    animation: pulse 1.4s ease-in-out infinite;
  }
  @keyframes pulse {
    50% {
      opacity: 0.45;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .live-dot {
      animation: none;
    }
  }
  /* A9 H3: Stop round is a pill, not a danger button. */
  .stop-round {
    display: flex;
    flex: none;
    gap: 8px;
  }
  .stop-round :global(.btn) {
    min-height: 28px;
    padding: 0 11px;
    border-color: var(--border-strong);
    border-radius: 22px;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  .toolbar {
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
    height: 40px;
    padding: 0 20px 0 12px;
    box-sizing: border-box;
  }
  .toolbar > :global(.picker) {
    flex: none;
  }
  .toolbar :global(.picker .trigger) {
    white-space: nowrap;
  }
  /* The first to give way: its whole text is in the details. */
  .round-standing {
    flex: 0 1 auto;
    min-width: 0;
    margin-left: 4px;
    overflow: hidden;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .round-lead {
    color: var(--text-base);
    font-weight: 500;
  }
  .details-button {
    display: flex;
    flex: none;
    align-items: center;
    gap: 4px;
    height: 28px;
    padding: 0 7px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .details-button:hover {
    background: var(--overlay-hover);
  }
  .details-button[aria-expanded="true"] > :global(svg) {
    rotate: 180deg;
  }
  /* What follows Details is at the row's end. */
  .round-standing ~ .plan-next,
  .round-standing ~ .running-pill,
  .round-standing ~ .stop-round,
  .round-standing ~ .stage-tabs {
    margin-left: auto;
  }
  .plan-next ~ .running-pill,
  .plan-next ~ .stop-round,
  .plan-next ~ .stage-tabs,
  .running-pill ~ .stop-round,
  .running-pill ~ .stage-tabs,
  .stop-round ~ .stage-tabs {
    margin-left: 0;
  }
  .plan-next {
    display: inline-flex;
    flex: none;
  }
  .plan-next :global(.btn) {
    min-height: 28px;
    white-space: nowrap;
  }
  .running-pill {
    display: flex;
    flex: none;
    align-items: center;
    gap: 7px;
    height: 28px;
    padding: 0 11px;
    box-sizing: border-box;
    border: 1px solid var(--running-border);
    border-radius: 22px;
    background: transparent;
    color: var(--running-fg);
    font: 500 12px/16px var(--font-sans);
    white-space: nowrap;
    cursor: pointer;
  }
  .running-pill:hover,
  .try-again:hover {
    background: var(--overlay-hover);
  }
  /* Under the rows; the details float over it, and it does not move for them. */
  .body {
    position: relative;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .round-details {
    position: absolute;
    inset: 0 0 auto;
    z-index: 15;
    max-height: 40%;
    padding: 16px 20px 18px;
    overflow: auto;
    box-sizing: border-box;
    border-bottom: 1px solid var(--border-base);
    background: var(--bg-layer-01);
    box-shadow: 0 16px 32px rgb(0 0 0 / 0.38);
  }
  /* What is not to be missed: full width, one under the other. */
  .refusal {
    display: flex;
    flex: none;
    align-items: center;
    gap: 9px;
    padding: 7px 20px;
    border-bottom: 1px solid var(--state-border-warning);
    background: var(--state-bg-warning);
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
  }
  .refusal.failed {
    border-color: var(--state-border-danger);
    background: var(--state-bg-danger);
  }
  .refusal > :global(svg) {
    flex: none;
    color: var(--state-fg-warning);
  }
  .refusal.failed > :global(svg) {
    color: var(--state-fg-danger);
  }
  .refusal > span {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .refusal strong {
    font-weight: 530;
  }
  .open-settings {
    flex: none;
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-base);
    font: 500 12px/18px var(--font-sans);
    text-decoration: underline;
    text-underline-offset: 3px;
    cursor: pointer;
  }
  /* The whole tab has one thing to say (R6, R14). */
  .empty {
    display: flex;
    flex: 1;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 0;
    padding: 20px;
    text-align: center;
  }
  .empty-title {
    color: var(--text-base);
    font: 530 13px/18px var(--font-sans);
  }
  .empty-line {
    max-width: 420px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .try-again {
    flex: none;
    height: 30px;
    padding: 0 11px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
  }
  .empty .try-again {
    margin-top: 8px;
  }
  .skeleton {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 8px;
    padding: 5px 20px 5px 12px;
  }
  .bones {
    display: flex;
    gap: 10px;
  }
  .bones span {
    height: 28px;
    border-radius: 6px;
    background: var(--bg-layer-01);
  }
  .bones.agents span {
    height: 24px;
  }
  .bone {
    height: 12px;
    border-radius: 4px;
    background: var(--bg-layer-01);
  }
  .pad {
    padding: 12px 20px;
  }
  .confirm-line {
    margin: 0;
  }
  .stage-tabs {
    display: flex;
    flex: none;
    gap: 2px;
    padding: 1px;
    border: 1px solid var(--border-base);
    border-radius: 7px;
    outline: none;
  }
  .tab {
    height: 24px;
    padding: 0 10px;
    border: none;
    border-radius: 5px;
    background: none;
    color: var(--text-muted);
    font: 530 12px/var(--lh-compact) var(--font-sans);
    white-space: nowrap;
    cursor: pointer;
  }
  .tab.selected {
    background: var(--bg-layer-02);
    color: var(--text-base);
  }
  .panel {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    min-height: 0;
    padding: 16px 20px;
    overflow: auto;
  }
  /* One column for every view, so that switching does not move the text. */
  .panel > :global(*) {
    width: 100%;
    max-width: 800px;
    margin-inline: auto;
    box-sizing: border-box;
  }
  /* A9 H3: the stage's thread fills the panel, its own scroller. */
  .panel > .stage-thread {
    display: flex;
    flex: 1;
    width: auto;
    max-width: none;
    min-height: 0;
    margin: 0 -20px -16px;
  }
  .stage-thread :global(.stage-chat) {
    flex: 1;
    min-height: 0;
  }
  .reply-foot {
    margin-top: 14px;
  }
  .check-note {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .check-note p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .skipped {
    font-size: 12px;
    color: var(--state-fg-warning, var(--text-muted));
  }
  /* A butler with nothing to do: said plainly, not as a warning. */
  .not-needed {
    font-size: 12px;
    color: var(--text-muted);
  }
  .drafts {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .briefing {
    margin: 0;
    max-height: 520px;
    padding: 10px;
    overflow: auto;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
    font: 12px/1.45 var(--font-mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .briefing-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  /* A9 H3b's cards: the question in mono, the facts under a rule at the left. */
  .draft {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 16px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--bg-deep);
  }
  .thesis {
    color: var(--text-base);
    font: 400 13px/20px var(--font-mono);
  }
  .facts {
    display: grid;
    grid-template-columns: 128px minmax(0, 1fr);
    gap: 4px 12px;
    margin: 0;
    padding-left: 14px;
    border-left: 1px solid var(--border-base);
    font-size: 12px;
    line-height: 18px;
  }
  .facts dt {
    color: var(--text-faint);
  }
  .facts dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .outcome {
    font-size: 12px;
    color: var(--text-muted);
    overflow-wrap: anywhere;
  }
  .promoted-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
  }
  .chip {
    flex: none;
    padding: 1px 0;
    border: 0;
    border-radius: 0;
    font: 530 11px/var(--lh-compact) var(--font-sans);
    white-space: nowrap;
  }
  .chip.approval {
    color: var(--state-fg-warning, var(--text-base));
  }
  .chip.approval::before {
    content: "⚠ ";
  }
  .chip.closed {
    color: var(--text-muted);
  }
  .chip.closed::before {
    content: "⊘ ";
  }
  /* Beside the rail, and on a tablet: the view switch is a button in the agents' row, and the
     round's heading its number alone. The round's status line gives way before its buttons. */
  @container planner (max-width: 940px) {
    .stage-tabs {
      display: none;
    }
    .toolbar :global(.picker .trigger .round-status) {
      display: none;
    }
  }
  /* A tablet's rows are touched (R7). */
  @media (max-width: 900px) {
    .toolbar {
      height: 44px;
    }
    .bones span {
      height: 44px;
    }
    .running-pill,
    .details-button,
    .try-again {
      height: 44px;
    }
    .plan-next :global(.btn),
    .stop-round :global(.btn) {
      min-height: 44px;
      padding: 0 14px;
    }
  }
</style>
