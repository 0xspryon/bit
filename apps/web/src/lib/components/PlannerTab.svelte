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
  import {
    bareToolName,
    bitMcpServerName,
    goalNeverStarted,
    steerNotDeliveredWords,
  } from "@bit/contracts";
  import { tick, untrack } from "svelte";

  import { IconCheck, IconClose, IconLock, IconPlay } from "../icons";
  import Button from "./Button.svelte";
  import CopyButton from "./CopyButton.svelte";
  import Markdown from "./Markdown.svelte";
  import { whenText, workersText } from "../goalFormat";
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
    stageWord,
    roundEndWord,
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
  let selected = $derived(
    rounds.find((round) => round.roundId === view.roundId) ?? rounds[0],
  );
  let stages = $derived(selected?.stages ?? []);
  let stage = $derived(
    stages.find((each) => each.stage === view.stage) ??
      stages.find((each) => each.status === "running") ??
      stages.at(-1),
  );
  let live = $derived(selected?.status === "running");
  let panels = $derived<readonly StagePanel[]>(
    stage?.kind === "main"
      ? ["transcript", "promoted", "briefing"]
      : ["transcript", "drafts", "briefing"],
  );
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
        return "Briefing";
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

  /** A stage's tool, without bit's MCP namespacing (`bit-<round>-s<n>`). */
  let serverName = $derived(
    selected === undefined || stage === undefined
      ? ""
      : bitMcpServerName(`${selected.roundId}-s${String(stage.stage)}`),
  );
  const itemLabel = (kind: string, raw: string | null): string => {
    const toolName =
      raw === null ? null : (bareToolName(raw, serverName) ?? raw);
    switch (kind) {
      case "turn.reply":
        return "Reply";
      case "turn.thinking":
        return "Thinking";
      case "tool.call":
        return toolName === null ? "Tool call" : `Called ${toolName}`;
      case "tool.result":
        return toolName === null ? "Tool result" : `${toolName} answered`;
      case "turn.other":
        return "Message";
      default:
        return kind;
    }
  };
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
        {whenText(app.planLoopRefusal.at)}: {app.planLoopRefusal.detail.replace(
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
              aria-current={chosen ? "true" : undefined}
              onclick={() => {
                view.pickRound(round.roundId);
              }}
            >
              <span class="round-head">
                <span class="round-name">Round {round.number}</span>
                <span class={["round-status", round.status]}
                  >{roundEndWord(round)}</span
                >
                <span class="when">{whenText(round.startedAt)}</span>
              </span>
              <span class="strip" aria-hidden="true">
                {#if round.stages.length === 0}
                  <span class="segment done"></span>
                {:else}
                  {#each round.stages as each (each.stage)}
                    <span class={["segment", each.status]}></span>
                  {/each}
                {/if}
              </span>
              {#if roundStartedBy(round) !== ""}
                <!-- What started it (slice 6c, A9 H3). -->
                <span class="round-trigger">{roundStartedBy(round)}</span>
              {/if}
              <span class="round-shape">{roundShape(round)}</span>
              <span
                class={["round-progress", round.nothingNew === true && "quiet"]}
                >{roundProgress(round)}</span
              >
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
            {whenText(selected.endedAt ?? selected.startedAt)}</span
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
          <Button
            variant="danger"
            size="sm"
            ariaLabel={`Stop round ${String(selected.number)}`}
            loading={app.roundStopping === selected.roundId}
            onclick={() => void stop(selected.roundId)}
          >
            <span class="with-icon"
              ><span class="stop-glyph" aria-hidden="true"></span>Stop round</span
            >
          </Button>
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
        <div
          class="stepper"
          role="tablist"
          aria-label="The round's stages"
          tabindex="-1"
          onkeydown={onStepKey}
        >
          {#each stages as each (each.stage)}
            {@const line = `${stageModel(each, app.harnesses)} · ${stageWord(each)}`}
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

        {#if stage !== undefined}
          <div
            id="stage-panel"
            class="panel"
            role="tabpanel"
            aria-labelledby="stage-tab-{panel}"
          >
            {#if panel === "transcript"}
              <p class="marker">{stageMarker(stage, stages)}</p>
              {#if stage.kind === "challenger" && stage.brief !== ""}
                <p class="brief">Its brief: “{stage.brief}”</p>
              {/if}
              {#if stage.status === "skipped" && stage.failure !== null}
                <p class="skipped" role="status">
                  Skipped: {stage.failure.replace(/\.+$/, "")}. The chain
                  carried on.
                </p>
              {/if}
              {#if view.narration?.key === stageKey}
                {#if view.narration.state === "failed"}
                  <p class="error">{view.narration.detail}</p>
                {:else if view.narration.state === "ready"}
                  {#if view.narration.value.items.length === 0}
                    <!-- A waiting or unreached stage's note is the server's, in its own words;
                         a skipped one's reason is the line above, so it is not said twice. -->
                    {#if stage.status !== "skipped"}
                      <p class="hint">{view.narration.value.note}</p>
                    {/if}
                  {:else}
                    <ol class="items">
                      {#each view.narration.value.items as item (item.id)}
                        <li class={["item", item.kind.replace(".", "-")]}>
                          <span class="item-label"
                            >{itemLabel(item.kind, item.toolName)}</span
                          >
                          {#if item.kind === "turn.reply"}
                            <div class="reply">
                              <Markdown text={item.body} />
                            </div>
                          {:else if item.body !== ""}
                            <pre class="body">{item.body}</pre>
                          {/if}
                        </li>
                      {/each}
                    </ol>
                    <p class="note">{view.narration.value.note}</p>
                  {/if}
                {:else}
                  <p class="hint" role="status">Reading its transcript…</p>
                {/if}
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
                            (draft === undefined
                              ? "Wrote it itself."
                              : "Promoted it.")}
                          {#if intent.status === "proposed" && intent.promotion?.approvalReason != null}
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
                        {#if intent.closure !== null}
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
                    Nothing was sent to this stage: it never started.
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
    grid-template-columns: clamp(240px, 26%, 320px) minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
    min-width: 0;
    min-height: 0;
  }
  .side {
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-right: 1px solid var(--border-muted);
  }
  .side-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 10px;
    padding: 12px 14px;
    border-bottom: 1px solid var(--border-muted);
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
  .rounds {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 6px;
    min-height: 0;
    margin: 0;
    padding: 10px;
    overflow: auto;
    list-style: none;
  }
  .round {
    display: flex;
    flex-direction: column;
    gap: 5px;
    width: 100%;
    padding: 9px 10px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
    color: var(--text-base);
    text-align: left;
    font: inherit;
    cursor: pointer;
  }
  .round:hover {
    background: var(--bg-layer-02);
  }
  .round.chosen {
    border-color: var(--border-focus);
  }
  .round:focus-visible,
  .step:focus-visible,
  .tab:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
  .round-head {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 2px 8px;
  }
  .round-name {
    white-space: nowrap;
    font: 600 13px/var(--lh-compact) var(--font-sans);
  }
  .round-status {
    font-size: 11px;
    color: var(--text-muted);
  }
  .round-status.running {
    color: var(--running-fg);
  }
  .when {
    margin-left: auto;
    font-size: 11px;
    color: var(--text-faint);
    white-space: nowrap;
  }
  .strip {
    display: flex;
    gap: 3px;
  }
  .segment {
    flex: 1;
    height: 5px;
    border-radius: 3px;
    background: var(--bg-layer-03, var(--border-base));
  }
  .segment.done {
    background: var(--state-fg-success);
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
  .round-shape,
  .round-trigger,
  .round-progress {
    font-size: 12px;
    color: var(--text-muted);
  }
  .round-progress {
    color: var(--text-base);
  }
  .round-progress.quiet {
    color: var(--text-muted);
  }
  .detail {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    min-height: 0;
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
    font: 600 14px/var(--lh-compact) var(--font-sans);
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
  .stepper {
    display: flex;
    flex: none;
    gap: 6px;
    padding: 0 20px 4px;
    overflow-x: auto;
  }
  /*
   * A step gives way down to its minimum before the stepper scrolls: its pill line ellipses
   * (the whole line is its title), so two stages fit at 1024 (goal port P3).
   */
  .step {
    display: flex;
    flex: 0 1 auto;
    align-items: flex-start;
    gap: 8px;
    min-width: 170px;
    padding: 7px 9px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
    color: var(--text-base);
    text-align: left;
    font: inherit;
    cursor: pointer;
  }
  .step.chosen {
    border-color: var(--border-focus);
    background: var(--bg-layer-02);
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
    font: 600 12px/var(--lh-compact) var(--font-sans);
  }
  .step-definition {
    font: 12px/var(--lh-compact) var(--font-mono);
    color: var(--text-muted);
  }
  /* Wraps rather than cuts (goal port D1): at 1024 a step is 170px, and "Claude Code ›
     Claude Haiku 4.5 (full access) · done" ended "Claude Code › Clau…". */
  .step-model {
    font-size: 11px;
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
  .marker {
    font-size: 12px;
    color: var(--text-muted);
  }
  .brief {
    font-size: 12px;
    font-style: italic;
  }
  .skipped {
    font-size: 12px;
    color: var(--state-fg-warning, var(--text-muted));
  }
  .items,
  .drafts {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .item {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 6px 8px;
    border-left: 2px solid var(--border-base);
  }
  .item.turn-thinking {
    color: var(--text-muted);
  }
  .item.tool-call,
  .item.tool-result {
    border-left-color: var(--state-border-info, var(--border-base));
  }
  .item-label {
    font: 530 11px/var(--lh-compact) var(--font-sans);
    color: var(--text-faint);
  }
  .body,
  .briefing {
    margin: 0;
    max-height: 260px;
    overflow: auto;
    font: 12px/1.45 var(--font-mono);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .briefing {
    max-height: 520px;
    padding: 10px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
  }
  .briefing-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .reply {
    font-size: 13px;
    min-width: 0;
  }
  .note {
    font-size: 11px;
    color: var(--text-faint);
  }
  .draft {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-md);
    background: var(--bg-layer-01);
  }
  .thesis {
    font: 530 13px/var(--lh-base) var(--font-sans);
  }
  .facts {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 4px 12px;
    margin: 0;
    font-size: 12px;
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
    padding: 1px 8px;
    border: 1px solid var(--border-base);
    border-radius: 99px;
    font: 530 11px/var(--lh-compact) var(--font-sans);
    white-space: nowrap;
  }
  .chip.approval {
    border-color: var(--state-border-warning, var(--border-base));
    background: var(--state-bg-warning, transparent);
    color: var(--state-fg-warning, var(--text-base));
  }
  .chip.closed {
    background: var(--bg-layer-02);
    color: var(--text-muted);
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
