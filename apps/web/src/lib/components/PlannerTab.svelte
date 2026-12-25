<script lang="ts">
  /**
   * The Planner tab (goal-loop slice 4a, A9 H3/H3b): rounds on the left, the selected
   * round's chain as a stepper, and the chosen stage's Transcript, Drafts (or the main
   * agent's Promoted view) and Briefing.
   *
   * **Read-only, by authority.** The planner can't be prompted: a round's messages are
   * assembled on the server from the goal's record and the stages before. What an operator
   * does here is start the next round with the chain in Settings, or stop the one running.
   *
   * **Every stage is a fresh session**, so there is no session grouping: each stage has its
   * own transcript, replayed from its harness session, and its own stored message (the
   * Briefing button). While a round runs the list and the open stage are re-read every few
   * seconds; a settled round is read once.
   *
   * Worker stops are not stage output and have no row here yet: nothing stops a worker on
   * the planner's behalf until a later slice gives it that tool.
   *
   * **Layout and keyboard (fix 1, H3, L7, M1).** The round list runs the tab's full height
   * under Plan next; the round's heading, the stage's panel tabs and Stop round share one
   * toolbar; the stepper's stages carry the design's status icons. The stepper and the
   * panel tabs are each an ARIA tablist with a roving tabindex: the arrows, Home and End
   * move the selection and focus together. Stop round puts focus on Plan next once the round
   * is stopped, or on the round's heading when Plan next is not offered — never the page.
   * Not yet: the T9 opening preview.
   */
  import When from "./When.svelte";
  import {
    STAGE_BUTLER_STOPPED,
    goalNeverStarted,
    isSideQuest,
    isWithdrawal,
    stageNotNeeded,
    steerNotDeliveredWords,
  } from "@bit/contracts";
  import { tick, untrack } from "svelte";

  import {
    IconAngleRight,
    IconCheck,
    IconClose,
    IconLock,
    IconPlay,
  } from "../icons";
  import { applyPlace, pathOf } from "../place";
  import { routedInApp } from "../placeLink";
  import Button from "./Button.svelte";
  import ConfirmAction from "./ConfirmAction.svelte";
  import ChatShell from "./ChatShell.svelte";
  import CopyButton from "./CopyButton.svelte";
  import { readOnlyChat, readOnlyGroups } from "../readOnlyConversation";
  import Markdown from "./Markdown.svelte";
  import { ageText, whenText, workersText } from "../goalFormat";
  import { closedInRound } from "../intentText";
  import { turnModelNameIn } from "../modelNames";
  import { carriedLine, notesCarried } from "../plannerChannels";
  import {
    PlannerView,
    promotedChip,
    roundProgress,
    roundShape,
    roundStartedBy,
    stageLabel,
    stageMarker,
    stageModel,
    stagePanels,
    stageWord,
    roundEndWord,
    type StagePanel,
  } from "../plannerView.svelte";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  const view = new PlannerView(() => app);
  /** A9 H3's foot: every planner session, on Agent sessions. */
  let sessionsPlace = $derived({
    kind: "section" as const,
    targetId: app.viewTargetId,
    section: "agent-sessions" as const,
  });
  const number = new Intl.NumberFormat();
  /** How often a running round and its open stage are re-read. */
  const REFRESH_MS = 2500;

  let goal = $derived(app.openGoalView);
  let inFlight = $derived(app.openGoalRunningRound);
  let rounds = $derived(
    app.planRoundsGoalId === app.openGoalId ? app.planRounds : [],
  );
  let selected = $derived(
    rounds.find((round) => round.roundId === view.roundId) ?? rounds[0],
  );
  let stages = $derived(selected?.stages ?? []);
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
  /** The confirmation is open. */
  let confirmButlerStop = $state(false);
  const stopButler = async (roundId: string): Promise<void> => {
    await app.stopButler(roundId);
    confirmButlerStop = false;
  };
  let stage = $derived(
    stages.find((each) => each.stage === view.stage) ??
      stages.find((each) => each.status === "running") ??
      stages.at(-1),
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
    if (!live && inFlight === undefined) return;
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
        return stage?.kind === "butler" ? "Inbox" : "Briefing";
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

  let side: HTMLElement | undefined = $state();
  let roundHeading: HTMLElement | undefined = $state();
  /**
   * Plan next, then focus on the new round's entry in the list (fix 2, L-a): the button
   * disables itself while the round opens, which drops focus to the page. A refused start
   * leaves no new round, so focus goes back to Plan next, by its refusal.
   */
  const planNext = async (): Promise<void> => {
    const before = rounds[0]?.roundId;
    await app.plan();
    const newest = app.planRounds[0];
    if (newest !== undefined && newest.roundId !== before) {
      view.pickRound(newest.roundId);
      await tick();
      side
        ?.querySelector<HTMLElement>(".rounds .round[aria-current='true']")
        ?.focus();
      return;
    }
    await tick();
    side
      ?.querySelector<HTMLButtonElement>(".side-head button:not(:disabled)")
      ?.focus();
  };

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
        if (!side?.querySelector(".side-head")?.contains(active)) return;
        if (!(active instanceof HTMLButtonElement) || !active.disabled) return;
      }
      planFocused = false;
      void tick().then(() =>
        side
          ?.querySelector<HTMLElement>(
            `.rounds .round[data-round-id="${CSS.escape(running)}"]`,
          )
          ?.focus(),
      );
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
    const next = side?.querySelector<HTMLButtonElement>(
      ".side-head button:not(:disabled)",
    );
    if (next !== null && next !== undefined) next.focus();
    else roundHeading?.focus();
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
      agent: stage === undefined ? "Planner" : stageLabel(stage),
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

<section class="planner" aria-labelledby="planner-heading">
  <h2 id="planner-heading" class="sr-only">Planner</h2>

  <aside class="side" bind:this={side}>
    <div
      class="side-head"
      onfocusin={onPlanFocusIn}
      onfocusout={onPlanFocusOut}
    >
      {#if goal !== undefined && goal.status === "running"}
        <Button
          variant="primary"
          size="sm"
          loading={app.planStarting}
          disabled={inFlight !== undefined}
          title={inFlight === undefined
            ? undefined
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
        <span class="hint">uses the planner chain in Settings</span>
      {:else if goal !== undefined && goalNeverStarted(goal)}
        <span class="hint"
          >This goal has not started: it opens no rounds until you start it.</span
        >
      {:else if goal !== undefined && goal.status === "paused"}
        <span class="hint"
          >This goal is paused: it starts no new rounds until it is resumed.</span
        >
      {:else if goal !== undefined}
        <span class="hint"
          >This goal is finished, so no further rounds are opened on it. Its
          rounds are below.</span
        >
      {/if}
    </div>

    {#if app.planDetail !== ""}
      <div class="side-note">
        <p class="error" role="alert">{app.planDetail}</p>
        {#if app.planRefusalSize !== undefined && app.planRefusalCeiling !== undefined}
          <p class="hint">
            The briefing is {number.format(app.planRefusalSize)} characters, over
            the
            {number.format(app.planRefusalCeiling)}-character ceiling. No round
            was opened: a planner is never given a shortened briefing.
          </p>
        {/if}
      </div>
    {/if}

    {#if app.planLoopRefusal !== undefined}
      <!-- A round Plan automatically could not start (goal port B1): said by name, retried on the next check. -->
      <p class="side-note loop-refusal" role="status">
        Plan automatically could not start a round
        <When at={app.planLoopRefusal.at} />: {app.planLoopRefusal.detail.replace(
          /[.\s]+$/u,
          "",
        )}. It tries again on its next check.
      </p>
    {/if}

    {#if app.planRoundsState === "failed"}
      <p class="side-note error" role="alert">{app.planRoundsDetail}</p>
    {:else if rounds.length === 0}
      <p class="side-note hint" role="status">
        {app.planRoundsState === "loading"
          ? "Reading this goal's rounds…"
          : "No round has been opened on this goal yet."}
      </p>
    {:else}
      <ol class="rounds" aria-label="Rounds">
        {#each rounds as round (round.roundId)}
          {@const chosen = round.roundId === selected?.roundId}
          <li>
            <button
              type="button"
              class={["round", chosen && "chosen"]}
              data-round-id={round.roundId}
              title={roundStartedBy(round) === ""
                ? undefined
                : `Started by ${roundStartedBy(round)}`}
              aria-current={chosen ? "true" : undefined}
              onclick={() => {
                view.pickRound(round.roundId);
              }}
            >
              <span class="round-head">
                <span class="round-icon" aria-hidden="true">
                  {#if round.status === "running"}
                    <span class="live-dot"></span>
                  {:else if round.status === "interrupted"}
                    <IconClose width="11" height="11" />
                  {:else}
                    <IconCheck width="11" height="11" />
                  {/if}
                </span>
                <span class="round-name">Round {round.number}</span>
                <span class={["round-status", round.status]}
                  >{roundEndWord(round)}</span
                >
                <span class="when" title={whenText(round.startedAt)}
                  >{ageText(round.startedAt)}</span
                >
              </span>
              <span class="round-line">
                <span class="strip" aria-hidden="true">
                  {#if round.stages.length === 0}
                    <span class="segment done"></span>
                  {:else}
                    {#each round.stages as each (each.stage)}
                      <span class={["segment", each.status]}></span>
                    {/each}
                  {/if}
                </span>
                <span class="round-shape">{roundShape(round)}</span>
              </span>
              {#if round.nothingNew === true}
                <span class="round-line">
                  <span class="nothing-new">Nothing new</span>
                  <span class="round-progress quiet"
                    >{roundProgress(round).replace(
                      /^Nothing new(,| ·) /u,
                      "",
                    )}</span
                  >
                </span>
              {:else}
                <span class="round-line round-progress"
                  >{roundProgress(round)}</span
                >
              {/if}
            </button>
          </li>
        {/each}
      </ol>
      {#if app.planRoundsTotal > rounds.length}
        <!-- The newest page only (goal port G2, G1 review L4): older ones on request. -->
        <p class="side-note hint older">
          The newest {number.format(rounds.length)} of {number.format(
            app.planRoundsTotal,
          )} rounds.
          <Button
            size="sm"
            variant="quiet"
            onclick={() => {
              app.showOlderRounds();
            }}>Show older rounds</Button
          >
        </p>
      {/if}
    {/if}
    <!-- A9 H3: every planner session, on Agent sessions. -->
    <p class="side-foot">
      <a
        href={pathOf(sessionsPlace)}
        onclick={(event) => {
          if (!routedInApp(event)) return;
          event.preventDefault();
          void applyPlace(app, sessionsPlace);
        }}>All planner sessions</a
      >
      <span>· in Agent sessions</span>
    </p>
  </aside>

  <div class="detail">
    {#if selected !== undefined}
      <div class="toolbar">
        <h3 tabindex="-1" bind:this={roundHeading}>
          Round {selected.number}
          <span class="sub"
            >{selected.status === "running"
              ? "started"
              : selected.status === "uncertain"
                ? "ended"
                : roundEndWord(selected)}
            <When at={selected.endedAt ?? selected.startedAt} /></span
          >
        </h3>
        {#if selected.notes.length > 0}
          <!-- The notes this round took when it started (H3's "notes: #3"), each to Overview. -->
          <span class="round-notes"
            >notes:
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
          </span>
        {/if}
        <span class="spacer"></span>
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
          <span class="stop-round"
            ><Button
              variant="outline"
              size="sm"
              ariaLabel={`Stop round ${String(selected.number)}`}
              loading={app.roundStopping === selected.roundId}
              onclick={() => void stop(selected.roundId)}
            >
              <span class="with-icon"
                ><span class="stop-glyph" aria-hidden="true"></span>Stop round</span
              >
            </Button></span
          >
        {/if}
      </div>
      {#if app.roundStopDetail !== ""}
        <p class="error pad" role="alert">{app.roundStopDetail}</p>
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
              {@const line = `${stageModel(each, app.harnesses)} · ${stageWord(each)}`}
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
                onclick={() => {
                  view.pickStage(each);
                }}
              >
                <span class="step-icon" aria-hidden="true">
                  {#if each.status === "done"}
                    <IconCheck width="11" height="11" />
                  {:else if each.status === "interrupted"}
                    <IconClose width="11" height="11" />
                  {:else}
                    <span class={["glyph", each.status]}></span>
                  {/if}
                </span>
                <span class="step-text">
                  <span class="step-name">{stageLabel(each)}</span>
                  <span class="step-definition">{each.definitionId}</span>
                  <span class="step-model" title={line}>{line}</span>
                </span>
              </button>
            {/each}
          </div>
          {#if butlerRunning && selected !== undefined}
            <!--
            Under the running Butler step, the first in the list (ST3c, B). Not inside the
            stepper: a tablist owns its tabs and nothing else.
          -->
            <div class="butler-stop">
              <span class="stop-round"
                ><Button
                  variant="outline"
                  size="sm"
                  ariaLabel={`Stop the butler of round ${String(selected.number)}`}
                  loading={app.butlerStopping === selected.roundId}
                  onclick={() => {
                    app.butlerStopDetail = "";
                    confirmButlerStop = true;
                  }}
                >
                  <span class="with-icon"
                    ><span class="stop-glyph" aria-hidden="true"></span>Stop
                    butler</span
                  >
                </Button></span
              >
            </div>
          {/if}
          {#if app.butlerStopDetail !== ""}
            <p class="error pad" role="alert">{app.butlerStopDetail}</p>
          {/if}
        </div>
        {#if confirmButlerStop && selected !== undefined}
          {@const roundId = selected.roundId}
          <ConfirmAction
            title="Stop the butler?"
            confirmLabel="Stop butler"
            workingLabel="Stopping…"
            working={app.butlerStopping === roundId}
            onconfirm={() => void stopButler(roundId)}
            oncancel={() => {
              confirmButlerStop = false;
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
              <!--
                The stage's session in the chat's look (bug-forge C2, A9 H3): the same thread,
                tool rows and thinking as the goal chat and the attempt page, read-only. The
                marker says what the stage was given; a challenger's brief sits under it.
              -->
              {#if stageNotNeeded(stage)}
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
              {:else if stage.status === "skipped" && stage.failure !== null}
                <p class="skipped" role="status">
                  Skipped: {stage.failure.replace(/\.+$/, "")}. {stage.kind ===
                  "butler"
                    ? "The round carried on with its chain; what the butler did not finish waits for the next round."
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
                What the main agent did with every stage's drafts: it promotes
                the round, decides for each intent whether it needs your
                approval and which worker runs it, and closes a draft that
                attempts already in the graph answer.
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
                    {stageNotNeeded(stage)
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
    <p class="footer">
      <IconLock width="11" height="11" aria-hidden="true" />
      The planner can't be prompted. To give it an idea, send a note from Chat.
    </p>
  </div>
</section>

<style>
  /*
   * H3: the round list is a full-height column with its own scroll; the detail beside it
   * keeps its toolbar and stepper in place and scrolls the panel. The goal page gives this
   * tab the whole of its body (Goal.svelte's `flush` panel).
   */
  .planner {
    display: grid;
    flex: 1;
    /* A9 H3: a 340px round list on the deep background. */
    grid-template-columns: clamp(260px, 30%, 340px) minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
    min-width: 0;
    min-height: 0;
  }
  .side {
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-right: 1px solid var(--border-base);
    background: var(--bg-deep);
  }
  .side-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 12px;
  }
  .side-head .hint {
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  /* A9 H3's foot: a link to every planner session, on Agent sessions. */
  .side-foot {
    display: flex;
    flex: none;
    align-items: center;
    gap: 4px;
    min-height: 41px;
    padding: 0 12px;
    box-sizing: border-box;
    border-top: 1px solid var(--border-muted);
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  .side-foot a {
    color: var(--text-muted);
    font-size: 12px;
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  .side-note {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 14px 0;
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
  /* A9 H3's rounds: plain rows, the chosen one on the layer. */
  .rounds {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    margin: 0;
    padding: 0 6px;
    overflow: auto;
    list-style: none;
  }
  .round {
    display: flex;
    flex-direction: column;
    gap: 5px;
    width: 100%;
    padding: 10px 12px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-base);
    text-align: left;
    font: inherit;
    cursor: pointer;
  }
  .round:hover {
    background: var(--overlay-hover);
  }
  .round.chosen {
    background: var(--bg-layer-01);
  }
  .round:focus-visible,
  .step:focus-visible,
  .tab:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .round-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .round-icon {
    display: inline-flex;
    flex: none;
    justify-content: center;
    width: 11px;
    color: var(--icon-muted);
  }
  .live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--running-fg);
  }
  .round-name {
    white-space: nowrap;
    font: 530 13px/18px var(--font-sans);
  }
  .round-status {
    font: 400 12px/16px var(--font-sans);
    color: var(--text-muted);
  }
  /*
    The list is as narrow as 259px (a 1024px window), and "butler + 5 stages · 1 skipped"
    beside a 140px strip does not fit in it (ST3b-1 review 1, L3). So the strip gives way
    first, down to 56px, and when the words still do not fit they go under it.
  */
  .round-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 10px;
    min-width: 0;
    padding-left: 19px;
  }
  .nothing-new {
    display: inline-flex;
    align-items: center;
    height: 18px;
    padding: 0 6px;
    box-sizing: border-box;
    border: 1px solid var(--border-base);
    border-radius: 4px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .round-status.running {
    color: var(--running-fg);
  }
  .when {
    margin-left: auto;
    font: 400 11px/16px var(--font-mono);
    color: var(--text-faint);
    white-space: nowrap;
  }
  /* A9 H3's strip: up to 140px of 4px segments; done muted, running green (decision 6). */
  .strip {
    display: flex;
    flex: 1 1 56px;
    gap: 3px;
    max-width: 140px;
  }
  .segment {
    flex: 1;
    height: 4px;
    border-radius: 2px;
    background: var(--border-base);
  }
  .segment.done {
    background: var(--icon-muted);
  }
  .segment.running {
    background: var(--running-fg);
    animation: pulse 1.4s ease-in-out infinite;
  }
  .segment.waiting,
  .segment.not_run {
    background: var(--border-base);
  }
  .segment.skipped {
    background: transparent;
    border: 1px dashed var(--state-fg-warning, var(--text-muted));
  }
  .segment.interrupted {
    background: var(--state-fg-danger);
  }
  @keyframes pulse {
    50% {
      opacity: 0.45;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .segment.running {
      animation: none;
    }
  }
  .round-shape {
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .round-progress {
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
  }
  .round-progress.quiet {
    padding: 0;
    color: var(--text-muted);
    font-family: var(--font-sans);
  }
  .detail {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    min-height: 0;
  }
  /* A9 H3: Stop round is a pill, not a danger button. */
  .stop-round :global(.btn) {
    min-height: 28px;
    padding: 0 11px;
    border-color: var(--border-strong);
    border-radius: 14px;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  .toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 12px;
    padding: 12px 20px 0;
  }
  .pad {
    padding: 0 20px;
  }
  .spacer {
    flex: 1;
  }
  h3 {
    margin: 0;
    font: 530 13px/18px var(--font-sans);
  }
  h3:focus-visible {
    border-radius: 3px;
    outline: 2px solid var(--border-focus);
    outline-offset: 2px;
  }
  .sub {
    margin-left: 6px;
    font-weight: 400;
    font-size: 12px;
    color: var(--text-muted);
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
  .rationale {
    font-size: 12px;
    line-height: var(--lh-base);
    color: var(--text-muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  /* A9 H3's stepper: 200px stages with a chevron between, under a rule. */
  /* The stepper and, while the butler runs, its Stop butler under it (ST3c, B). */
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
  .butler-stop {
    display: flex;
    padding: 0 20px 12px;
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
  @media (max-width: 900px) {
    .planner {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto minmax(0, 1fr);
      overflow: auto;
    }
    .side {
      border-right: none;
      border-bottom: 1px solid var(--border-muted);
    }
    .rounds {
      max-height: 220px;
    }
  }
</style>
