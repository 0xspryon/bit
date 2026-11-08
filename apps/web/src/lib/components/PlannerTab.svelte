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
   */
  import { bareToolName, bitMcpServerName } from "@bit/contracts";
  import { untrack } from "svelte";

  import Button from "./Button.svelte";
  import CopyButton from "./CopyButton.svelte";
  import Markdown from "./Markdown.svelte";
  import { whenText, workersText } from "../goalFormat";
  import {
    PlannerView,
    promotedChip,
    roundProgress,
    roundShape,
    stageLabel,
    stageMarker,
    stageModel,
    stageStatusWord,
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

  <div class="bar">
    {#if goal !== undefined && goal.status === "running"}
      <Button
        variant="primary"
        loading={app.planStarting}
        disabled={inFlight !== undefined}
        title={inFlight === undefined
          ? undefined
          : "A round is planning this goal; one planner works a goal at a time."}
        onclick={() => void app.plan()}
      >
        {app.planStarting ? "Opening a round…" : "Plan next"}
      </Button>
      <span class="hint">uses the planner chain in Settings</span>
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
    <p class="error" role="alert">{app.planDetail}</p>
    {#if app.planRefusalSize !== undefined && app.planRefusalCeiling !== undefined}
      <p class="hint">
        The briefing is {number.format(app.planRefusalSize)} characters, over the
        {number.format(app.planRefusalCeiling)}-character ceiling. No round was
        opened: a planner is never given a shortened briefing.
      </p>
    {/if}
  {/if}

  {#if app.planRoundsState === "failed"}
    <p class="error" role="alert">{app.planRoundsDetail}</p>
  {:else if rounds.length === 0}
    <p class="hint" role="status">
      {app.planRoundsState === "loading"
        ? "Reading this goal's rounds…"
        : "No round has been opened on this goal yet."}
    </p>
  {:else}
    <div class="layout">
      <ol class="rounds" aria-label="Rounds">
        {#each rounds as round (round.roundId)}
          {@const chosen = round.roundId === selected?.roundId}
          <li>
            <button
              type="button"
              class={["round", chosen && "chosen"]}
              aria-current={chosen ? "true" : undefined}
              onclick={() => {
                view.pickRound(round.roundId);
              }}
            >
              <span class="round-head">
                <span class="round-name">Round {round.number}</span>
                <span class={["round-status", round.status]}
                  >{round.status === "settled"
                    ? "settled"
                    : round.status === "running"
                      ? "running"
                      : round.status === "interrupted"
                        ? "stopped"
                        : "uncertain"}</span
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
              <span class="round-shape">{roundShape(round)}</span>
              <span
                class={["round-progress", round.nothingNew === true && "quiet"]}
                >{roundProgress(round)}</span
              >
            </button>
          </li>
        {/each}
      </ol>

      {#if selected !== undefined}
        <div class="detail">
          <div class="detail-head">
            <h3>
              Round {selected.number}
              <span class="sub"
                >{selected.status === "running" ? "started" : "settled"}
                {whenText(selected.endedAt ?? selected.startedAt)}</span
              >
            </h3>
            {#if inFlight?.roundId === selected.roundId}
              <Button
                variant="danger"
                size="sm"
                loading={app.roundStopping === selected.roundId}
                onclick={() => void app.stopRound(selected.roundId)}
              >
                Stop round
              </Button>
            {/if}
          </div>
          {#if app.roundStopDetail !== ""}
            <p class="error" role="alert">{app.roundStopDetail}</p>
          {/if}
          {#if selected.dispositionRationale !== null && selected.dispositionRationale !== ""}
            <p class="rationale">{selected.dispositionRationale}</p>
          {/if}

          {#if stages.length === 0}
            <p class="hint">
              This round ran before the planner chain: its main agent was its
              only stage, and its prose is the harness's (the goal's older
              rounds keep only their conclusion and the intents they added).
            </p>
          {:else}
            <ol class="stepper" aria-label="The round's stages">
              {#each stages as each (each.stage)}
                {@const chosen = each.stage === stage?.stage}
                <li>
                  <button
                    type="button"
                    class={["step", each.status, chosen && "chosen"]}
                    aria-current={chosen ? "step" : undefined}
                    onclick={() => {
                      view.pickStage(each);
                    }}
                  >
                    <span class="step-name">{stageLabel(each)}</span>
                    <span class="step-definition">{each.definitionId}</span>
                    <span class="step-model"
                      >{stageModel(each)} · {stageStatusWord(each.status)}</span
                    >
                  </button>
                </li>
              {/each}
            </ol>

            {#if stage !== undefined}
              <div class="stage-tabs" role="tablist" aria-label="This stage">
                {#each panels as each (each)}
                  <button
                    type="button"
                    role="tab"
                    id="stage-tab-{each}"
                    aria-selected={panel === each}
                    aria-controls="stage-panel"
                    class={["tab", panel === each && "selected"]}
                    onclick={() => {
                      view.panel = each;
                    }}>{panelLabel(each)}</button
                  >
                {/each}
              </div>

              <div
                id="stage-panel"
                class="panel"
                role="tabpanel"
                aria-labelledby="stage-tab-{panel}"
              >
                {#if panel === "transcript"}
                  <p class="marker">{stageMarker(stage)}</p>
                  {#if stage.kind === "challenger" && stage.brief !== ""}
                    <p class="brief">Its brief: “{stage.brief}”</p>
                  {/if}
                  {#if stage.status === "skipped" && stage.failure !== null}
                    <p class="skipped" role="status">
                      Skipped: {stage.failure}. The chain carried on.
                    </p>
                  {:else if stage.status === "waiting"}
                    <p class="hint">
                      Waiting for the stages before it. It starts in a fresh
                      session once they end.
                    </p>
                  {:else if stage.status === "not_run"}
                    <p class="hint">
                      Not run: the round ended before its turn.
                    </p>
                  {/if}
                  {#if view.narration?.key === stageKey}
                    {#if view.narration.state === "failed"}
                      <p class="error">{view.narration.detail}</p>
                    {:else if view.narration.state === "ready"}
                      {#if view.narration.value.items.length === 0}
                        <p class="hint">{view.narration.value.note}</p>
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
                    What the main agent did with every stage's drafts: it
                    promotes the round, decides for each intent whether it needs
                    your approval and which worker runs it, and closes a draft
                    that attempts already in the graph answer.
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
                                intent.status === "closed_by_planner" &&
                                  "closed",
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
                                Worker: {workersText(intent.workers)}.
                              {/if}
                            </dd>
                            {#if intent.closure !== null}
                              <dt>Cites</dt>
                              <dd>
                                {intent.closure.attemptIds
                                  .map((id) => `Attempt ${id}`)
                                  .join(", ")} · under: {intent.closure
                                  .conditions}. My call, not a test result — you
                                can reopen it on the Intents tab.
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
                          >Exactly what this stage was sent, stored when it ran
                          ·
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
        </div>
      {/if}
    </div>
  {/if}

  <p class="footer">The planner can't be prompted.</p>
</section>

<style>
  .planner {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }
  .bar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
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
  .layout {
    display: grid;
    grid-template-columns: minmax(200px, 260px) minmax(0, 1fr);
    gap: 16px;
    align-items: start;
  }
  .rounds {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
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
    gap: 8px;
  }
  .round-name {
    font: 600 13px/var(--lh-compact) var(--font-sans);
  }
  .round-status {
    font-size: 11px;
    color: var(--text-muted);
  }
  .round-status.running {
    color: var(--state-fg-info);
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
    background: var(--state-fg-info);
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
  }
  .detail-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  h3 {
    margin: 0;
    font: 600 14px/var(--lh-compact) var(--font-sans);
  }
  .sub {
    margin-left: 6px;
    font-weight: 400;
    font-size: 12px;
    color: var(--text-muted);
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
    gap: 6px;
    margin: 0;
    padding: 0 0 4px;
    list-style: none;
    overflow-x: auto;
  }
  .step {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 150px;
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
  .step-name {
    font: 600 12px/var(--lh-compact) var(--font-sans);
  }
  .step-definition {
    font: 12px/var(--lh-compact) var(--font-mono);
    color: var(--text-muted);
  }
  .step-model {
    font-size: 11px;
    color: var(--text-faint);
  }
  .step.running .step-model {
    color: var(--state-fg-info);
  }
  .stage-tabs {
    display: flex;
    gap: 4px;
    border-bottom: 1px solid var(--border-base);
  }
  .tab {
    padding: 6px 10px;
    border: none;
    border-bottom: 2px solid transparent;
    background: none;
    color: var(--text-muted);
    font: 530 12px/var(--lh-compact) var(--font-sans);
    cursor: pointer;
  }
  .tab.selected {
    border-bottom-color: var(--border-focus);
    color: var(--text-base);
  }
  .panel {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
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
    font-size: 12px;
    color: var(--text-faint);
  }
  @media (max-width: 900px) {
    .layout {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
