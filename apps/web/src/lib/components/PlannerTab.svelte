<script lang="ts">
  /**
   * The Planner tab (goal-loop slice 4a, A9 H3/H3b; A23): the open round, picked in a
   * dropdown that is also its heading; its chain as a stepper, and the chosen stage's
   * Transcript, Drafts (or the main agent's Promoted view) and Briefing.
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
   * **Layout and keyboard (fix 1, H3, L7, M1; A23).** One row holds the round's heading with
   * its menu, Previous and Next, Plan next, the stage's panel tabs, Stop butler and Stop
   * round, and wraps when they do not fit; why a round did not start is under it. The
   * stepper's stages carry the design's status icons. The stepper and the panel tabs are each
   * an ARIA tablist with a roving tabindex: the arrows, Home and End move the selection and
   * focus together. Stop round puts focus on Plan next once the round is stopped, or on the
   * round's heading when Plan next is not offered — never the page.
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
    steerNotDeliveredWords,
  } from "@bit/contracts";
  import { onDestroy, tick, untrack } from "svelte";

  import {
    IconAngleLeft,
    IconAngleRight,
    IconCheck,
    IconClose,
    IconLock,
    IconPlay,
    IconWarning,
    IconPause,
  } from "../icons";
  import Button from "./Button.svelte";
  import ConfirmAction from "./ConfirmAction.svelte";
  import ChatShell from "./ChatShell.svelte";
  import CopyButton from "./CopyButton.svelte";
  import { readOnlyChat, readOnlyGroups } from "../readOnlyConversation";
  import Markdown from "./Markdown.svelte";
  import { workersText } from "../goalFormat";
  import { closedInRound } from "../intentText";
  import { turnModelNameIn } from "../modelNames";
  import { carriedLine, notesCarried } from "../plannerChannels";
  import {
    PlannerView,
    checkNote,
    defaultStage,
    plansRound,
    promotedChip,
    roundCheckLine,
    roundPauseWords,
    shownStages,
    stageLabel,
    stageMarker,
    stageModel,
    stagePanels,
    stageRefused,
    stageWord,
    type StagePanel,
  } from "../plannerView.svelte";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  const view = new PlannerView(() => app);
  const number = new Intl.NumberFormat();
  /** How often a running round and its open stage are re-read. */
  const REFRESH_MS = 2500;
  /** A round opens on the stage that planned it: the fourth, once a fallback did. */
  const intoView = (step: HTMLElement) =>
    step.scrollIntoView?.({ block: "nearest", inline: "nearest" });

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
  let at = $derived(
    rounds.findIndex((round) => round.roundId === selected?.roundId),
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
  /** What the stepper draws: a stage for a refusal shows once there is one (fallback1). */
  let stages = $derived(shownStages(allStages));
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
        // The butler is handed its inbox, not the goal's briefing (surface tree ST3b-1).
        // An evaluator is handed the transcript it reads (round fallback1).
        return stage?.kind === "butler"
          ? "Inbox"
          : stage?.kind === "evaluator"
            ? "What it read"
            : "Briefing";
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
  const onStepKey = (event: KeyboardEvent): void => {
    const to = tabTarget(
      event.key,
      stages.findIndex((each) => each.stage === stage?.stage),
      stages.length,
    );
    const next = to === undefined ? undefined : stages[to];
    if (next === undefined) return;
    event.preventDefault();
    view.pickStage(next);
    void tick().then(() =>
      document.getElementById(`stage-step-${String(next.stage)}`)?.focus(),
    );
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
  let previousOff = $derived(
    readingOlder || at < 0 || (at === rounds.length - 1 && !more),
  );
  let nextOff = $derived(at <= 0);
  /** The round before the open one; the oldest one read reads older ones first. */
  const previous = async (): Promise<void> => {
    if (previousOff) return;
    const from = app.openRoundId;
    if (at === rounds.length - 1) await readOlder();
    const older = rounds[at + 1];
    if (app.openRoundId === from && at >= 0 && older !== undefined)
      app.openRound(older.roundId);
  };
  const next = (): void => {
    const newer = rounds[at - 1];
    if (!nextOff && newer !== undefined) app.openRound(newer.roundId);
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
   * Stop round when the round ends by itself, Plan next when the goal is paused — leaves it
   * on the round's heading, never on the page.
   */
  $effect.pre(() => {
    void [
      newerRunning?.roundId,
      butlerRunning,
      stage?.stage,
      inFlight?.roundId,
      goal?.status,
      unknown,
      app.planRoundsDetail,
    ];
    untrack(() => {
      const active = document.activeElement;
      if (active === null || section?.contains(active) !== true) return;
      if (active === section) return;
      void tick().then(() => {
        if (!active.isConnected && document.activeElement === document.body)
          focusHeading();
      });
    });
  });

  /**
   * Whether focus is on Plan next, or was until the button was disabled under it (slice 4a
   * review 3, 4c): a round started elsewhere — another tab, the goal agent — reaches this tab
   * on the live feed and disables the focused button, which drops focus to the page. A
   * focus moving somewhere else clears it; one simply lost (no `relatedTarget`) does not.
   */
  let planFocused = false;
  const onPlanFocusIn = (): void => {
    planFocused = true;
  };
  const onPlanFocusOut = (event: FocusEvent): void => {
    if (event.relatedTarget !== null) planFocused = false;
  };
  $effect(() => {
    const running = inFlight?.roundId;
    if (running === undefined || app.planStarting) return;
    untrack(() => {
      if (!planFocused) return;
      const active = document.activeElement;
      if (active !== null && active !== document.body) {
        if (!row?.querySelector(".plan-next")?.contains(active)) return;
        if (!(active instanceof HTMLButtonElement) || !active.disabled) return;
      }
      planFocused = false;
      void tick().then(() => {
        if (runningPill === undefined) focusHeading();
        else runningPill.focus();
      });
    });
  });

  /**
   * A round header's note link, by name (fix 1): "Note #2: <its text>", from the goal's
   * channels; "Note #2" alone when they are not read.
   */
  const noteLinkName = (number: number): string => {
    const text = app.plannerNote(number)?.view.text;
    return text === undefined
      ? `Note #${String(number)}`
      : `Note #${String(number)}: ${text}`;
  };

  /** Stop round, then focus on Plan next, or the round's heading (M1). */
  const stop = async (roundId: string): Promise<void> => {
    await app.stopRound(roundId);
    await tick();
    (planButton() ?? picker)?.focus();
  };

  /**
   * The open stage's transcript as `ChatShell` draws it (bug-forge C2, A9 H3): the stage's
   * replay, read again every few seconds while it runs, cut into the chat's turns. No
   * composer: the planner can't be prompted, which the tab's own foot says.
   */
  /**
   * What a stage with nothing to show says, under its lead (bug-forge C2 fix 1, L3): short,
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
                  // Said once, by the stage's own lead: no note over its words, and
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
    footer: () => ({
      agent: stage === undefined ? "Planner" : stageLabel(stage, stages),
      // A turn's own model, as the session reported it (fix 1, N4; Follow-ups T, B).
      name: (model: string) =>
        turnModelNameIn(
          app.harnesses,
          {
            instanceId:
              stage?.ran?.instanceId ?? stage?.requested.harness ?? null,
          },
          model,
        ),
    }),
  });

  /**
   * Whether the stage's thread has nothing to draw (bug-forge C2 fix 2, N4): no turns, or
   * only a group with no rows and no message — what a harness that holds nothing yet
   * answers with. Its one short line is said then, not an empty thread under the lead.
   */
  let stageNothing = $derived(
    stageChat.groups.every(
      (group) => group.rows.length === 0 && group.subject.message === null,
    ),
  );
</script>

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
        <span style:width="60px"></span>
        <span style:width="230px" style:margin-left="auto"></span>
      </div>
      <span class="bone" style:width="80%"></span>
      <span class="bone" style:width="60%"></span>
      <div class="bones tall">
        <span style:width="200px"></span>
        <span style:width="200px"></span>
      </div>
    </div>
  {:else}
    <div class="toolbar" bind:this={row}>
      <div class="round-controls">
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
          <div class="arrows">
            <!-- Off, not disabled: a press that reaches the end keeps its focus. -->
            <button
              type="button"
              class="arrow"
              aria-label="Previous round"
              title="Previous round"
              aria-disabled={previousOff}
              onclick={() => void previous()}
              ><IconAngleLeft width="14" height="14" /></button
            >
            <button
              type="button"
              class="arrow"
              aria-label="Next round"
              title="Next round"
              aria-disabled={nextOff}
              onclick={next}><IconAngleRight width="14" height="14" /></button
            >
          </div>
        {/if}
        {#if goal !== undefined && goal.status === "running"}
          <span
            class="plan-next"
            role="none"
            onfocusin={onPlanFocusIn}
            onfocusout={onPlanFocusOut}
          >
            <Button
              variant={inFlight === undefined ? "primary" : "outline"}
              size="sm"
              loading={app.planStarting}
              disabled={inFlight !== undefined}
              title={inFlight === undefined
                ? "Uses the planner chain in Settings"
                : "A round is planning this goal; one planner works a goal at a time."}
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
        {:else if goal !== undefined}
          <span class="hint goal-line"
            >{goalNeverStarted(goal)
              ? "This goal has not started: it opens no rounds until you start it."
              : goal.status === "paused"
                ? "This goal is paused: it starts no new rounds until it is resumed."
                : "This goal is finished, so no further rounds are opened on it."}</span
          >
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
      </div>
      {#if selected !== undefined}
        <div class="round-view">
          {#if stages.length > 0 && stage !== undefined}
            <div
              class="stage-tabs"
              role="tablist"
              aria-label="This stage"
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
          {#if inFlight?.roundId === selected.roundId}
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
        </div>
      {/if}
    </div>

    <!-- Why a round did not start: about starting one, not about the open round (R12). -->
    {#if app.planDetail !== ""}
      <div class="refusal" role="alert">
        <IconWarning width="13" height="13" aria-hidden="true" />
        <span>
          {app.planDetail}
          {#if app.planRefusalSize !== undefined && app.planRefusalCeiling !== undefined}
            The briefing is {number.format(app.planRefusalSize)} characters, over
            the
            {number.format(app.planRefusalCeiling)}-character ceiling. No round
            was opened: a planner is never given a shortened briefing.
          {/if}
        </span>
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
      </div>
    {/if}

    {#if app.planRoundsDetail !== ""}
      <!-- With rounds on screen they stay: only the news could not be read. -->
      <div class={rounds.length === 0 ? "empty" : "refusal"} role="alert">
        {#if rounds.length > 0}
          <IconWarning width="13" height="13" aria-hidden="true" />
        {/if}
        <p class="empty-title">Rounds could not be read</p>
        <p class="empty-line">
          {app.planRoundsDetail} A round may still be running.
        </p>
        <button
          type="button"
          class="try-again"
          aria-disabled={retrying}
          onclick={() => void retry()}
          >{retrying ? "Reading…" : "Try again"}</button
        >
      </div>
    {:else if rounds.length === 0}
      {#if goal?.status === "running"}
        <div class="empty">
          <p class="empty-title">No rounds yet</p>
          <p class="empty-line">
            A round reads what is known so far and proposes intents. Plan next
            starts the first one.
          </p>
        </div>
      {/if}
    {:else if unknown}
      <div class="empty" role="status">
        <p class="empty-title">This goal has no such round</p>
        <p class="empty-line">
          The address names <code>{app.openRoundId}</code>, which is not one of
          this goal's rounds.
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
    {/if}

    {#if selected !== undefined}
      {#if app.roundStopDetail !== ""}
        <p class="error pad" role="alert">{app.roundStopDetail}</p>
      {/if}
      {#if app.butlerStopDetail !== ""}
        <p class="error pad" role="alert">{app.butlerStopDetail}</p>
      {/if}
      {#if selected.notes.length > 0}
        <!-- The notes this round took when it started (H3's "notes: #3"), each to Overview. -->
        <p class="round-notes pad">
          notes:
          {#each selected.notes as note, index (note.noteId)}{#if index > 0},{/if}
            <button
              type="button"
              class="note-link"
              aria-label={noteLinkName(note.number)}
              title="{noteLinkName(note.number)} · on Overview"
              onclick={() => app.showPlannerNote(note.number)}
              >#{note.number}</button
            >
          {/each}
        </p>
      {/if}
      {#if notesCarried(selected.notes, selected.status !== "running").length > 0}
        {@const carried = notesCarried(
          selected.notes,
          selected.status !== "running",
        )}
        <!--
          A round that ended without resolving a note it took (stopped, failed, a skipped
          main stage, a restart): the note was never lost, it went on to the next round.
        -->
        <p class="carried pad" role="note">{carriedLine(carried)}</p>
      {/if}
      {#if checkLine !== ""}
        <!-- A planning agent was refused, or nobody could say (round fallback1). -->
        <div class="refusal" role="note" data-part="round-check">
          <IconWarning width="13" height="13" aria-hidden="true" />
          <span>
            {checkLine}
            {#if selected.stopped !== null}
              {stageLabel(selected.stopped)}: “{selected.stopped.words}”
            {/if}
          </span>
        </div>
      {/if}
      {#if roundPauseWords(selected) !== ""}
        <!-- The round paused its goal (round savepause1): the reason follows. -->
        <p class="paused pad" data-part="round-pause">
          <IconPause width="12" height="12" aria-hidden="true" />
          {roundPauseWords(
            selected,
          )}{#if selected.pauseConstraintId !== undefined}{" "}· constraint
            <code>{selected.pauseConstraintId}</code>{/if}
        </p>
      {/if}
      {#if selected.dispositionRationale !== null && selected.dispositionRationale !== ""}
        <p class="rationale pad">{selected.dispositionRationale}</p>
      {/if}
      {#if selected.steers.length > 0}
        <!--
          Steers the goal agent queued for this round's main agent (fix 2), with what became
          of each. One that was not delivered says why and stays with this round.
        -->
        <ul class="steers pad" aria-label="Steers queued for the main agent">
          {#each selected.steers as steer (steer.messageId)}
            <li class={["steer", steer.state]}>
              <span class={["chip", steer.state === "not_delivered" && "lost"]}
                >{steer.state === "queued"
                  ? "Steer queued"
                  : steer.state === "delivered"
                    ? "Steer delivered"
                    : "Steer not delivered"}</span
              >
              <span class="steer-text">
                “{steer.directive}”
                {#if steer.state === "queued"}
                  <span class="hint"
                    >Waiting for the main agent; it is delivered only if the
                    round gets that far.</span
                  >
                {:else if steer.state === "delivered"}
                  <span class="hint">The main agent took it.</span>
                {:else if steer.reason !== null}
                  <span class="hint"
                    >Not delivered: {steerNotDeliveredWords(steer.reason)}. It
                    was not moved to a later round; ask the goal agent to send
                    it again if it still matters.</span
                  >
                {/if}
              </span>
            </li>
          {/each}
        </ul>
      {/if}

      {#if stages.length === 0}
        <p class="hint pad">
          This round ran before the planner chain: its main agent was its only
          stage, and its prose is the harness's (the goal's older rounds keep
          only their conclusion and the intents they added).
        </p>
      {:else}
        <div class="stages-head">
          <div
            class="stepper"
            role="tablist"
            aria-label="The round's stages"
            tabindex="-1"
            onkeydown={onStepKey}
          >
            {#each stages as each, at (each.stage)}
              {@const line = `${stageModel(each, app.harnesses)} · ${stageWord(each, stages)}`}
              {#if at > 0}
                <span class="chev" aria-hidden="true"
                  ><IconAngleRight width="10" height="10" /></span
                >
              {/if}
              {@const chosen = each.stage === stage?.stage}
              <button
                type="button"
                role="tab"
                id="stage-step-{each.stage}"
                class={["step", each.status, chosen && "chosen"]}
                aria-selected={chosen}
                aria-controls="stage-panel"
                tabindex={chosen ? 0 : -1}
                {@attach chosen ? intoView : undefined}
                onclick={() => {
                  view.pickStage(each);
                }}
              >
                <span class="step-icon" aria-hidden="true">
                  {#if stageRefused(each)}
                    <span class="refused-icon"
                      ><IconWarning width="11" height="11" /></span
                    >
                  {:else if each.status === "done"}
                    <IconCheck width="11" height="11" />
                  {:else if each.status === "interrupted"}
                    <IconClose width="11" height="11" />
                  {:else}
                    <span class={["glyph", each.status]}></span>
                  {/if}
                </span>
                <span class="step-text">
                  <span class="step-name">{stageLabel(each, stages)}</span>
                  <span class="step-definition">{each.definitionId}</span>
                  <span class="step-model" title={line}>{line}</span>
                </span>
              </button>
            {/each}
          </div>
        </div>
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
                tool rows and thinking as the goal chat and the attempt page, read-only. The
                marker says what the stage was given; a challenger's brief sits under it.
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
                <!--
                  Nothing to show yet, or nothing at all: the lead H3 draws over a running
                  stage, then one short line (fix 1, L3) — not the shell's empty heading.
                -->
                <div class="stage-empty">
                  {@render lead()}
                  <!-- A butler with nothing to do has said so above: not twice. -->
                  {#if !stageNotNeeded(stage)}
                    <p class="hint" role="status">{stageEmpty}</p>
                  {/if}
                </div>
              {:else}
                <div class="stage-thread">
                  <ChatShell
                    session={stageChat}
                    id="stage-transcript"
                    rootClass="stage-chat"
                  >
                    {#snippet separator()}
                      {@render lead()}
                    {/snippet}
                  </ChatShell>
                </div>
              {/if}
              {#snippet lead()}
                <div class="lead">
                  <p class="marker">
                    <span>{stageMarker(stage, stages)}</span>
                  </p>
                  {#if stage.kind === "challenger" && stage.brief !== ""}
                    <p class="brief">
                      <span class="brief-label">Its brief:</span>
                      “{stage.brief}”
                    </p>
                  {/if}
                </div>
              {/snippet}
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
                          <dt>Challenger {suggestion.stage}</dt>
                          <dd>Suggests: {suggestion.text}</dd>
                        {/each}
                      </dl>
                      <p class="outcome">
                        {became === undefined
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
                          <dt>Challenger {draft.stage}</dt>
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
                      label="Copy this stage's briefing"
                    />
                  </div>
                  <pre class="briefing">{view.briefing.value.text}</pre>
                {/if}
              {:else if view.briefing?.key === stageKey && view.briefing.state === "failed"}
                <p class="error">{view.briefing.detail}</p>
              {:else}
                <p class="hint" role="status">Reading its briefing…</p>
              {/if}
            {/if}
          </div>
        {/if}
      {/if}
    {/if}
  {/if}
  <p class="footer">
    <IconLock width="11" height="11" aria-hidden="true" />
    The planner can't be prompted. To give it an idea, send a note from Chat.
  </p>
</section>

<style>
  /*
   * The row, the round's lines and its stepper keep their place and the panel scrolls. The
   * goal page gives this tab the whole of its body (Goal.svelte's `flush` panel).
   */
  .planner {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    min-height: 0;
    outline: none;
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
  .step:focus-visible,
  .tab:focus-visible,
  .arrow:focus-visible,
  .running-pill:focus-visible,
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
    min-height: 30px;
    padding: 0 11px;
    border-color: var(--border-strong);
    border-radius: 22px;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  .toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 12px 20px 0;
  }
  .round-controls {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    min-width: 0;
  }
  .round-view {
    display: flex;
    flex: 1 0 auto;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
  }
  .arrows {
    display: flex;
    flex: none;
  }
  .arrow {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    cursor: pointer;
  }
  .arrow:hover:not([aria-disabled="true"]) {
    background: var(--overlay-hover);
  }
  .arrow[aria-disabled="true"] {
    opacity: 0.35;
    cursor: default;
  }
  .plan-next {
    display: inline-flex;
    flex: none;
  }
  .plan-next :global(.btn) {
    min-height: 30px;
    white-space: nowrap;
  }
  .running-pill {
    display: flex;
    flex: none;
    align-items: center;
    gap: 7px;
    height: 30px;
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
  /* Why a round did not start, or the rounds could not be read, over the round (R12). */
  .refusal {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 9px;
    margin: 0 20px;
    padding: 9px 12px;
    border: 1px solid var(--state-border-warning);
    border-radius: 7px;
    color: var(--text-base);
    font: 400 12px/18px var(--font-sans);
  }
  .refusal > :global(svg) {
    flex: none;
    color: var(--state-fg-warning);
  }
  .refusal > span {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .refusal .empty-title {
    font: 500 12px/18px var(--font-sans);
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
  .refusal .empty-line {
    flex: 1;
    max-width: none;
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
    gap: 10px;
    padding: 12px 20px;
  }
  .bones {
    display: flex;
    gap: 10px;
  }
  .bones span {
    height: 30px;
    border-radius: 6px;
    background: var(--bg-layer-01);
  }
  .bones.tall span {
    height: 74px;
  }
  .bone {
    height: 12px;
    border-radius: 4px;
    background: var(--bg-layer-01);
  }
  .pad {
    padding: 0 20px;
  }
  .round-notes {
    color: var(--text-muted);
    font-size: 12px;
  }
  .note-link {
    margin-left: 4px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-base);
    font: 600 12px/var(--lh-compact) var(--font-mono);
    text-decoration: underline;
    cursor: pointer;
  }
  .note-link:focus-visible {
    border-radius: 2px;
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .carried {
    margin: 0;
    font-size: 12px;
    color: var(--text-muted);
  }
  .steers {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    list-style: none;
  }
  .steer {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    font-size: 12px;
  }
  .steer-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .chip.lost {
    border-color: var(--state-border-danger, var(--border-base));
    background: var(--state-bg-danger, transparent);
    color: var(--state-fg-danger, var(--text-base));
  }
  .paused {
    color: var(--text-base);
    font: 600 12px/18px var(--font-sans);
  }
  .rationale {
    font-size: 12px;
    line-height: var(--lh-base);
    color: var(--text-muted);
    max-width: 1000px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  /* A9 H3's stepper: 200px stages with a chevron between, under a rule. */
  .stages-head {
    flex: none;
    border-bottom: 1px solid var(--border-muted);
  }
  .stepper {
    display: flex;
    flex: none;
    align-items: center;
    gap: 6px;
    padding: 0 20px 12px;
    overflow-x: auto;
  }
  .confirm-line {
    margin: 0;
  }
  .chev {
    display: inline-flex;
    flex: none;
    color: var(--text-faint);
  }
  /*
   * A step gives way down to its minimum before the stepper scrolls: its pill line ellipses
   * (the whole line is its title), so two stages fit at 1024 (goal port P3).
   */
  .step {
    display: flex;
    flex: 0 1 200px;
    align-items: center;
    gap: 10px;
    min-width: 170px;
    padding: 8px 12px;
    box-sizing: border-box;
    border: 1px solid var(--border-muted);
    border-radius: 7px;
    background: transparent;
    color: var(--text-base);
    text-align: left;
    font: inherit;
    cursor: pointer;
  }
  .step:hover {
    background: var(--overlay-hover);
  }
  .step.chosen {
    border-color: var(--border-strong);
    background: var(--bg-layer-01);
  }
  .step.skipped {
    border-style: dashed;
  }
  .step-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .step-icon {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 12px;
    height: 16px;
    color: var(--text-muted);
  }
  .step.done .step-icon {
    color: var(--state-fg-success);
  }
  .step .refused-icon {
    display: inline-flex;
    color: var(--state-fg-warning);
  }
  .step.interrupted .step-icon {
    color: var(--state-fg-danger);
  }
  .glyph {
    width: 8px;
    height: 8px;
    border: 1.5px solid currentColor;
    border-radius: 50%;
  }
  .glyph.running {
    border-color: var(--running-fg);
    background: var(--running-fg);
  }
  .glyph.skipped {
    border-style: dashed;
    border-color: var(--state-fg-warning, var(--text-muted));
  }
  .glyph.not_run {
    opacity: 0.5;
  }
  .step-name {
    font: 500 13px/18px var(--font-sans);
  }
  .step-definition {
    font: 400 11px/16px var(--font-mono);
    color: var(--text-muted);
  }
  /* Wraps rather than cuts (goal port D1): at 1024 a step is 170px, and "Claude Code ›
     Claude Haiku 4.5 (full access) · done" ended "Claude Code › Clau…". */
  .step-model {
    font: 400 11px/16px var(--font-mono);
    color: var(--text-faint);
    overflow-wrap: anywhere;
  }
  .step.running .step-model {
    color: var(--running-fg);
  }
  .stage-tabs {
    display: inline-flex;
    padding: 2px;
    border: 1px solid var(--border-muted);
    border-radius: 8px;
    outline: none;
  }
  .stepper {
    outline: none;
  }
  .tab {
    padding: 4px 10px;
    border: none;
    border-radius: 6px;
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
    padding: 4px 20px 16px;
    overflow: auto;
  }
  /* A9 H3: the stage's thread fills the panel, its own scroller. */
  .stage-thread {
    display: flex;
    flex: 1;
    min-height: 0;
    margin: 0 -20px -16px;
  }
  .stage-thread :global(.stage-chat) {
    flex: 1;
    min-height: 0;
  }
  /* A stage with nothing to show: its lead and one line, in the thread's column. */
  .stage-empty {
    display: flex;
    flex-direction: column;
    gap: 12px;
    width: 100%;
    max-width: 800px;
    margin: 0 auto;
    padding: 16px 0;
  }
  /* The lead of the thread: the marker as a centred mono line between rules, then the brief. */
  .lead {
    /* The whole row of the chat's separator, or the rules beside the marker have no width. */
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 4px 0 8px;
  }
  .marker {
    display: flex;
    align-items: center;
    gap: 12px;
    margin: 0;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
    text-align: center;
  }
  .marker::before,
  .marker::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--border-muted);
  }
  .brief {
    margin: 0;
    padding-left: 12px;
    border-left: 2px solid var(--border-strong);
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
  }
  .brief-label {
    font-weight: 500;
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
  .footer {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: auto;
    padding: 10px 20px;
    border-top: 1px solid var(--border-muted);
    font-size: 12px;
    color: var(--text-faint);
  }
  /* The round first, then what you view of it, on a line of its own (R7–R10). */
  @media (max-width: 1100px) {
    .round-view {
      flex-basis: 100%;
      justify-content: flex-start;
    }
    .stop-round {
      margin-left: auto;
    }
  }
  /* A tablet's rows are touched (R7). */
  @media (max-width: 900px) {
    .arrow {
      width: 44px;
      height: 44px;
    }
    .bones:not(.tall) span {
      height: 44px;
    }
    .tab {
      min-height: 38px;
      padding: 0 14px;
    }
    .running-pill,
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
