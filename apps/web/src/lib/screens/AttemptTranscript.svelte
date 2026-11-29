<script lang="ts">
  /**
   * One worker attempt's conversation, read-only, in the chat's look (bug-forge C1).
   *
   * `/t/<target>/attempts/<attempt>`: reached from an attempt's Transcript ↗ or View
   * transcript on the Intents tab, from a claimed intent's Open worker, and from Agent
   * sessions. The design has no frame of its own for it, so it follows A9 H2's chat — the
   * same thread, message, tool-row and thinking components the goal chat draws, through
   * {@link ChatShell} — with **no composer**: a worker's transcript is never typed into.
   *
   * **The header names where it ran**: the goal and the intent (the intent a link back to
   * its row on the Intents tab, the attempt in view), the attempt with its chip, its worker
   * as `instance › model › thinking`, and how long it ran. The conversation is the
   * harness's, replayed by the server as the live stream's own items
   * (`GET …/attempts/<id>/narration`), and a running attempt's live items join it at the
   * floor the request was sent at, so a watched worker reads as the goal chat does.
   *
   * **Its records come with the replay** (bug-forge C1 fix 2, M1): Run started, what the
   * worker recorded and Run settled are read by the same request from the target's file, and
   * the live feed adds only what is committed after it. The feed keeps a target's newest
   * 500 items, so on a busy target an older attempt's records are long gone from it.
   */
  import type { LiveItem } from "@bit/contracts";

  import ChatShell from "../components/ChatShell.svelte";
  import AttemptChip from "../components/AttemptChip.svelte";
  import type { ThreadTurn } from "../chatShell";
  import { readOnlyChat, readOnlyGroups } from "../readOnlyConversation";
  import { modelNameIn } from "../modelNames";
  import type { ConversationReplayView } from "../conversationChat";
  import {
    attemptChip,
    durationText,
    goalTitle,
    pillWords,
    whenText,
  } from "../goalFormat";
  import { IconAngleLeft } from "../icons";
  import { applyPlace, pathOf } from "../place";
  import { routedInApp } from "../placeLink";
  import type { App } from "../app.svelte";

  let { app }: { app: App } = $props();

  let attemptId = $derived(app.transcriptAttemptId);
  let narration = $derived(
    app.transcript !== undefined && app.transcript.attemptId === attemptId
      ? app.transcript
      : undefined,
  );
  /** The goal's intent this attempt ran under, once the goal's intents are read. */
  let intent = $derived(
    narration === undefined
      ? app.intents.find((each) =>
          each.attemptList.some((attempt) => attempt.attemptId === attemptId),
        )
      : app.intents.find((each) => each.intentId === narration.intentId),
  );
  let attempt = $derived(
    intent?.attemptList.find((each) => each.attemptId === attemptId),
  );
  let goal = $derived(
    intent !== undefined && app.openGoalId === intent.goalId
      ? app.openGoalView
      : undefined,
  );
  let running = $derived(attempt?.status === "running");
  let chip = $derived(attempt === undefined ? undefined : attemptChip(attempt));

  /** Ticks while it runs, so the duration moves. */
  let now = $state(Date.now());
  $effect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      now = Date.now();
    }, 1000);
    return () => clearInterval(timer);
  });

  /** The replay as a chat's history: the server's items, nothing queued, nothing asked. */
  let replay = $derived<
    | { readonly view: ConversationReplayView; readonly floor: number }
    | undefined
  >(
    narration === undefined
      ? undefined
      : {
          view: {
            source: narration.source,
            note: narration.note,
            truncated: narration.truncated,
            items: narration.items,
            queued: [],
            question: null,
            at: Date.now(),
            continuation: "fresh",
          },
          floor: app.transcriptFloor ?? 0,
        },
  );
  let live = $derived<readonly LiveItem[]>(
    app.liveTargetId === app.viewTargetId ? app.liveItems : [],
  );

  /**
   * What the page says when the server sent only the newest of the attempt's records
   * (bug-forge C1 fix 2, M1): a gap the operator is told about, never a silent one.
   */
  const recordsMarker = (omitted: number): string =>
    omitted === 0
      ? ""
      : `This attempt's ${String(omitted)} oldest record${omitted === 1 ? " is" : "s are"} not shown: only its newest are.`;

  const WORDS = {
    working: "The worker is working.",
    copyReply: "Copy the worker's reply",
    stopTurn: "",
    stopBackground: "",
    messageLabel: "",
    sendLabel: "",
    sendTitle: "",
    sendQueuedTitle: "",
    countTitle: "",
    elapsedLead: "Running for",
    questionsAsked: (count: number) =>
      count === 1
        ? "The worker asks a question"
        : `The worker asks ${String(count)} questions`,
  };

  const session = readOnlyChat({
    groups: () =>
      readOnlyGroups({
        replay,
        live,
        conversationId: attemptId,
        routeOf: (item) => item.attemptId ?? null,
        working: running,
        agent: "worker",
        records: narration?.records ?? [],
      }),
    label: "Attempt transcript",
    empty: () =>
      narration === undefined
        ? app.transcriptDetail !== ""
          ? app.transcriptDetail
          : "Reading this attempt's transcript…"
        : narration.note,
    turn: () => ({
      working: running,
      background: false,
      stopping: false,
      ...(attempt === undefined ? {} : { since: attempt.startedAt }),
    }),
    marker: () => recordsMarker(narration?.recordsOmitted ?? 0),
    words: WORDS,
    footer: () => ({
      agent: "Worker",
      model: attempt?.pill.model ?? "",
      // A turn's own model, as the session reported it, by its label (fix 1, N4).
      name: (model: string) =>
        modelNameIn(
          app.harnesses,
          { instanceId: attempt?.pill.harness ?? null },
          model,
        ),
    }),
  });

  /** The intent's row on the Intents tab, this attempt in view: the way back. */
  let back = $derived(
    intent === undefined
      ? undefined
      : {
          kind: "goal" as const,
          targetId: app.viewTargetId,
          goalId: intent.goalId,
          tab: "intents" as const,
          intent: intent.intentId,
          attempt: attemptId,
        },
  );
</script>

<div class="attempt-page">
  <header class="head">
    <div class="trail">
      {#if back !== undefined}
        <a
          class="back"
          href={pathOf(back)}
          onclick={(event) => {
            if (!routedInApp(event)) return;
            event.preventDefault();
            void applyPlace(app, back);
          }}
        >
          <IconAngleLeft width="11" height="11" aria-hidden="true" />
          Back to the intent
        </a>
      {/if}
      {#if goal !== undefined}
        <span class="goal" title={goalTitle(goal)}>{goalTitle(goal)}</span>
      {/if}
    </div>
    {#if intent !== undefined}
      <h1 class="question mono" title={intent.question}>{intent.question}</h1>
    {/if}
    <div class="facts">
      <span class="label mono"
        >{attempt === undefined
          ? "Attempt"
          : `Attempt ${String(attempt.number)}`}</span
      >
      {#if chip !== undefined}
        <AttemptChip label={chip.label} kind={chip.kind} />
      {/if}
      {#if attempt !== undefined}
        <span class="who">
          {#if chip !== undefined && chip.lead !== ""}{chip.lead} ·
          {/if}{attempt.chainIndex === null
            ? "Worker"
            : `Worker ${String(attempt.chainIndex + 1)}`}{" "}<span
            class="faint">·</span
          >
          <span class="mono pill">{pillWords(attempt.pill, app.harnesses)}</span
          >
        </span>
        <span class="time mono" title={whenText(attempt.startedAt)}
          >{running ? "running for " : "ran "}{durationText(
            attempt.startedAt,
            attempt.endedAt ?? now,
          )}</span
        >
      {/if}
    </div>
  </header>

  <div class="thread">
    {#key attemptId}
      <ChatShell
        session={session as never}
        id="attempt-transcript"
        rootClass="attempt-chat"
        floating
      />
    {/key}
  </div>
</div>

<style>
  .attempt-page {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  /* The session strip of A9 H2, holding what A7's session header says. */
  .head {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 6px;
    padding: 14px 32px 12px;
    border-bottom: 1px solid var(--border-base);
  }
  .trail {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
    font: 400 12px/16px var(--font-sans);
  }
  .back {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 5px;
    color: var(--text-muted);
    text-decoration: none;
  }
  .back:hover {
    color: var(--text-base);
  }
  .goal {
    min-width: 0;
    overflow: hidden;
    color: var(--text-faint);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .question {
    margin: 0;
    overflow: hidden;
    color: var(--text-base);
    font: 400 14px/20px var(--font-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .facts {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  .label {
    flex: none;
    color: var(--text-base);
  }
  .who {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .faint {
    color: var(--text-faint);
  }
  .pill {
    color: var(--text-muted);
  }
  .time {
    flex: none;
    margin-left: auto;
    color: var(--text-faint);
    font-size: 11px;
  }
  .thread {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    padding: 0 32px 16px;
  }
</style>
