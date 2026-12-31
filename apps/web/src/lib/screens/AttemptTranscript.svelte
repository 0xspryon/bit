<script lang="ts">
  /**
   * One worker attempt, read like a chat (bug-forge C3, A12 W1–W4): the Worker transcript.
   *
   * **Under its goal**, on the Intents tab: `/t/<t>/goals/<g>/intents/<i>/attempts/<a>`,
   * the crumbs `Goals › goal › Intents › intent › Attempt N · Worker N`, back to the open
   * intent. Reached from Transcript ↗, View transcript, a claimed intent's Open worker, the
   * Overview links and an older `/t/<t>/attempts/<a>` link, which the read renames.
   *
   * **The header** names the worker, its state chip and how long it ran; the sub-line says
   * which attempt on which question, and either when it was claimed and from which round or
   * when it ended and why. Its ⋯ menu holds H4g's attempt actions: Stop worker… (off once it
   * finished) and Resume in another worker….
   *
   * **The stream** is the chat's: worker prose, tool calls folded to a line each, and the
   * messages it got — the operator's, the goal chat's, the planner's and bit's constraint
   * notices, in the same bubble, the last three led by their sender's word (`Goal chat:`,
   * `Planner:`, `Constraints:`) and with only their
   * time under them. **No start or end markers**: the header carries the state, so the run's
   * own Run started / Run settled records are left out. The one tool call drawn as a card is
   * `end_attempt` (W4), always last: the verdict, the reason, the handoff summary and the
   * worker that continues from it.
   *
   * **The composer** floats as the goal chat's (A9 H2c): the agent pill, disabled (the
   * definition the planner chose; it never changes mid-attempt), the instance pill held,
   * and send. It messages the running worker on top of its current step — bit stores nothing
   * of it: the words reach this page on the live stream as they are sent, and from the
   * harness's own transcript after a reload. Disabled once the attempt ended ("This attempt
   * has ended") or a Pause or End wind-down reached it.
   */
  import {
    MARKER_KIND_LABELS,
    markerResultLabel,
    outdatedFactLine,
    type IntentView,
    type LiveItem,
  } from "@bit/contracts";

  import AgentPill from "../components/AgentPill.svelte";
  import AttemptChip from "../components/AttemptChip.svelte";
  import ChatShell from "../components/ChatShell.svelte";
  import IntentDialogs from "../components/IntentDialogs.svelte";
  import Markdown from "../components/Markdown.svelte";
  import MarkedText from "../components/MarkedText.svelte";
  import MenuButton from "../components/MenuButton.svelte";
  import ModelChip from "../components/ModelChip.svelte";
  import StreamCursor from "../components/StreamCursor.svelte";
  import CopyButton from "../components/CopyButton.svelte";
  import {
    clockLabel,
    type ChatComposerSource,
    type ThreadTurn,
  } from "../chatShell";
  import type { ChatGroup } from "../chat";
  import { readOnlyChat, readOnlyGroups } from "../readOnlyConversation";
  import { turnModelNameIn } from "../modelNames";
  import type { ConversationReplayView } from "../conversationChat";
  import { acceptedByWords } from "../reportsText";
  import {
    attemptChip,
    attemptCompactionLine,
    attemptResultLabel,
    durationText,
    pillParts,
    refusedAttempt,
    resumableAttempt,
    resumeWorkerIndex,
    reasonLabel,
    verdictLabel,
    whenText,
    parkedTurnWords,
    parkedWords,
    PARKED_NO_START,
    verdictsToldWords,
  } from "../goalFormat";
  import { IconAngleLeft, IconEllipsisH, IconFlag, IconPause } from "../icons";
  import { attemptCheckNote } from "../intentText";
  import { endConstraintWords } from "../constraintsText";
  import { applyPlace, pathOf, type Place } from "../place";
  import { routedInApp } from "../placeLink";
  import type { App } from "../app.svelte";

  import { LEFT_UNCHECKED_TITLE, leftUnchecked } from "../triageWords";

  let { app }: { app: App } = $props();

  let attemptId = $derived(app.transcriptAttemptId);
  let narration = $derived(
    app.transcript !== undefined && app.transcript.attemptId === attemptId
      ? app.transcript
      : undefined,
  );
  /** The goal's intent this attempt ran under, once the goal's intents are read. */
  let intent = $derived<IntentView | undefined>(
    app.intents.find((each) =>
      narration === undefined
        ? each.attemptList.some((attempt) => attempt.attemptId === attemptId)
        : each.intentId === narration.intentId,
    ),
  );
  let attempt = $derived(
    intent?.attemptList.find((each) => each.attemptId === attemptId),
  );
  let running = $derived(attempt?.status === "running");
  let windingDown = $derived(running && attempt?.windDown != null);
  /**
   * The header's chip (A12): the Intents tab's, except that a planner's stop reads
   * "Stopped by planner" — its two-word reason is on the sub-line (W3).
   */
  let chip = $derived.by(() => {
    if (attempt === undefined) return undefined;
    const own = attemptChip(attempt);
    return attempt.stop?.by === "planner"
      ? { ...own, label: "Stopped by planner" }
      : own;
  });
  let workerName = $derived(
    attempt?.chainIndex === null || attempt?.chainIndex === undefined
      ? "Worker"
      : `Worker ${String(attempt.chainIndex + 1)}`,
  );
  /** What was found of its run once it had ended (round workerfb1). */
  let check = $derived(
    attempt === undefined ? undefined : attemptCheckNote(attempt),
  );
  /** Its worker's own end (end_attempt), when it called it. */
  let ended = $derived(attempt?.end ?? undefined);
  /**
   * A finding intent's end, as its card reads it (findings loop F6b-2, A12 W8): the result
   * — a Positive end with none given is `confirmed` (`endResultOf`) — the report this
   * attempt had accepted, and each declared marker with what the worker reported of it.
   */
  let finding = $derived.by(() => {
    if (ended === undefined || intent?.kind !== "finding") return undefined;
    const result =
      ended.result ?? (ended.verdict === "positive" ? "confirmed" : undefined);
    const report = (intent.reports ?? [])
      .filter(
        (each) =>
          each.attemptId === attemptId &&
          each.state === "accepted" &&
          each.findingId !== null,
      )
      .at(-1);
    const markers = (intent.markers ?? []).flatMap((marker) => {
      const seen = ended?.markerResults?.find(
        (each) => each.marker === marker.id,
      );
      return seen === undefined
        ? []
        : [{ ...marker, result: seen.result, note: seen.note ?? null }];
    });
    return { result, report, markers };
  });
  /** Where a finding opens. */
  const findingPlace = (findingId: string): Place => ({
    kind: "finding",
    targetId: app.viewTargetId,
    findingId,
  });
  /** The target's Constraints page: where the rule an end was blocked by is kept. */
  let constraintsPlace = $derived<Place>({
    kind: "section",
    targetId: app.viewTargetId,
    section: "constraints",
  });
  /** The target's Facts page: where a fact a check disagreed with is kept. */
  let factsPlace = $derived<Place>({
    kind: "section",
    targetId: app.viewTargetId,
    section: "facts",
  });

  /** Ticks while it runs, so the elapsed time moves. */
  let now = $state(Date.now());
  $effect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      now = Date.now();
    }, 1000);
    return () => clearInterval(timer);
  });

  /** The round that made its intent: "Round 3", or `undefined` for one the operator added. */
  let fromRound = $derived.by(() => {
    const roundId = intent?.promotion?.roundId;
    if (roundId === undefined) return undefined;
    const round = app.planRounds.find((each) => each.roundId === roundId);
    return round === undefined
      ? "a planner round"
      : `Round ${String(round.number)}`;
  });

  /**
   * The worker that continues from this attempt (A12 W4: "Next: Worker 2 · … · queued"): its
   * chain's next worker, as the attempt that ran it or as still to come.
   */
  let next = $derived.by(() => {
    if (intent === undefined || attempt === undefined) return undefined;
    // A later attempt reopened this one's session (bug-forge C4): that is what came next.
    if ((attempt.resumedAs ?? null) !== null) {
      const line = `Resumed as attempt ${String(attempt.resumedAs?.number)} in the same session`;
      return { name: "Resumed", pill: "", state: "", line };
    }
    if (attempt.chainIndex === null) return undefined;
    /*
     * An end without a verdict in a Pause is Paused (fix 1, N3): the same chain worker
     * resumes it, from its summary — "Resume continues from this summary" until it does,
     * then the attempt that did. Nothing comes next after an End.
     */
    if (ended?.verdict === null) {
      const resumed = intent.attemptList.find(
        (each) => each.resumedFrom === attempt.attemptId,
      );
      if (resumed === undefined)
        return attempt.windDown?.why === "paused"
          ? {
              name: "Resume",
              pill: "",
              state: "continues from this summary",
              line: "Resume continues from this summary",
            }
          : undefined;
      const parts = pillParts(resumed.pill, app.harnesses);
      const name =
        resumed.chainIndex === null
          ? "Worker"
          : `Worker ${String(resumed.chainIndex + 1)}`;
      const pill = [parts.harness, parts.model]
        .filter((part) => part !== "")
        .join(" · ");
      const state =
        resumed.status === "running"
          ? "running, resumed from this summary"
          : "resumed from this summary";
      return {
        name,
        pill,
        state,
        line: [name, pill, state].filter((part) => part !== "").join(" · "),
      };
    }
    const index = attempt.chainIndex + 1;
    const worker = intent.chain[index];
    if (worker === undefined) return undefined;
    const ran: IntentView["attemptList"][number] | undefined =
      intent.attemptList.find(
        (each) =>
          each.chainIndex === index && each.startedAt >= attempt.startedAt,
      );
    // The goal's fallback worker comes next only once its turn has (round workerfb1).
    if (
      ran === undefined &&
      worker.from === "fallback" &&
      intent.chainNext !== index
    )
      return undefined;
    const parts = pillParts(ran?.pill ?? worker.pill, app.harnesses);
    const name = `Worker ${String(index + 1)}`;
    const pill = [parts.harness, parts.model]
      .filter((part) => part !== "")
      .join(" · ");
    const state =
      ran === undefined
        ? intent.status === "claimed" || intent.status === "open"
          ? "queued, continues from this summary"
          : ""
        : ran.status === "running"
          ? "running, continued from this summary"
          : "continued from this summary";
    return {
      name,
      pill,
      state,
      line: [name, pill, state].filter((part) => part !== "").join(" · "),
    };
  });

  /** The sub-line's last clause: why it ended, or what comes next (A12 W3/W4). */
  let endedWhy = $derived.by(() => {
    if (attempt === undefined || chip === undefined) return "";
    if (attempt.stop?.by === "planner")
      return attempt.stop.reason ?? "Stopped by planner";
    // Reopened by a later attempt (bug-forge C4), whatever ended it.
    if (next?.name === "Resumed") return next.line;
    if (refusedAttempt(attempt))
      return `does not count${next === undefined ? "" : next.state.startsWith("queued") ? ` · ${next.name} queued next` : ` · ${next.name} continued from it`}`;
    // Paused with no verdict (fix 1, N3): what comes next.
    if (ended?.verdict === null && next !== undefined)
      return next.name === "Resume"
        ? next.line
        : `${next.name} resumed from it`;
    if (
      ended !== undefined &&
      ended.verdict !== "positive" &&
      next !== undefined
    )
      return next.state.startsWith("queued")
        ? `${next.name} queued next`
        : `${next.name} continued from it`;
    if (ended?.verdict === "positive") return "completed the intent";
    // The last worker's own verdict ended the chain: what became of the intent.
    if (
      ended?.verdict != null &&
      intent !== undefined &&
      intent.status.startsWith("completed_")
    )
      return `completed the intent: ${verdictLabel(ended.verdict)}`;
    if (chip.lead !== "") return chip.lead;
    return chip.label;
  });

  let subLine = $derived.by(() => {
    if (attempt === undefined) return "";
    if (running)
      return [
        `claimed ${durationText(attempt.startedAt, now)} ago`,
        ...(fromRound === undefined ? [] : [`intent from ${fromRound}`]),
      ].join(" · ");
    return [
      ...(attempt.endedAt === null
        ? []
        : [
            // A parked attempt's turn ended; the attempt waits (findings loop F6c).
            `${attempt.parked === undefined ? "ended" : "turn ended"} ${clockLabel(attempt.endedAt)}`,
          ]),
      ...(endedWhy === "" ? [] : [endedWhy]),
    ].join(" · ");
  });

  /** The ⋯ menu (H4g's actions): Stop worker… while it runs, Resume in another worker…. */
  let resumable = $derived(
    intent === undefined ? undefined : resumableAttempt(intent),
  );
  let goalRunning = $derived(app.openGoalView?.status === "running");
  let menu = $derived(
    attempt === undefined || intent === undefined
      ? []
      : [
          {
            id: "stop",
            label: "Stop worker…",
            // A parked worker (findings loop F6c) is stopped as a running one is.
            disabled: !(
              (running && ended === undefined) ||
              attempt.parked !== undefined
            ),
            ...((running && ended === undefined) || attempt.parked !== undefined
              ? {}
              : { title: "This attempt has ended." }),
          },
          {
            id: "resume",
            label: "Resume in another worker…",
            disabled: !(
              resumable?.attemptId === attempt.attemptId && goalRunning
            ),
            hint: `A new worker continues from where this attempt left off${resumable?.attemptId === attempt.attemptId ? ` (Worker ${String(resumeWorkerIndex(intent, attempt) + 1)} by default)` : ""}.`,
            ...(resumable?.attemptId === attempt.attemptId && goalRunning
              ? {}
              : {
                  title: running
                    ? "It is still running."
                    : attempt.parked !== undefined
                      ? PARKED_NO_START
                      : goalRunning
                        ? "Its intent has moved on: nothing waits on this attempt."
                        : "The goal is not running.",
                }),
          },
        ],
  );
  const pick = (id: string): void => {
    if (intent === undefined || attempt === undefined) return;
    if (id === "stop")
      app.openIntentDialog({
        kind: "stop",
        intentId: intent.intentId,
        attemptId: attempt.attemptId,
      });
    else if (id === "resume")
      app.openIntentDialog({
        kind: "resume",
        intentId: intent.intentId,
        attemptId: attempt.attemptId,
      });
  };

  /**
   * What the stream leaves out: the run's own start and end records (no markers, A12), the
   * `end_attempt` call, which is drawn once as its card, last, and a report's own records
   * (F6b-2 review 1, M1): the `submit_report` and `await_report_verdict` rows already say
   * where the report stands, and A12 W7 has no separate stage line.
   */
  const isEndCall = (item: LiveItem): boolean =>
    /(^|_)end_attempt$/u.test(item.toolName ?? item.tool ?? "");
  const shownItem = (item: LiveItem): boolean =>
    !isEndCall(item) &&
    item.kind !== "run.started" &&
    item.kind !== "run.settled" &&
    !item.kind.startsWith("report.") &&
    // The harness's "taken" mark is for a chat's own queued rows; this page keeps none.
    item.kind !== "turn.taken";
  /**
   * The items a stream keeps: {@link shownItem}'s, and not the end_attempt call's result
   * either — a result names its call only by id.
   */
  const shownOf = (items: readonly LiveItem[]): readonly LiveItem[] => {
    const endCalls = new Set(
      items
        .filter((item) => isEndCall(item) && item.callId !== null)
        .map((item) => item.callId),
    );
    return items.filter(
      (item) =>
        shownItem(item) && (item.callId === null || !endCalls.has(item.callId)),
    );
  };

  /**
   * A planner's stop message, as bit recorded it (A12 W3: "its message is the last thing in
   * the stream"), when the harness's transcript does not hold it: a stop ends the session
   * right after its message goes in, and Pi takes a steer into its transcript only at its
   * next step. The message is bit's own record of an agent's words, never the operator's.
   */
  const stopBubble = (items: readonly LiveItem[]): readonly LiveItem[] => {
    const stop = attempt?.stop;
    if (
      stop === null ||
      stop === undefined ||
      stop.by !== "planner" ||
      stop.message === undefined ||
      stop.message === null ||
      stop.message === ""
    )
      return [];
    const message = stop.message;
    if (
      items.some(
        (item) => item.kind === "turn.operator" && item.body.includes(message),
      )
    )
      return [];
    return [
      {
        _tag: "item",
        id: `record:stop:${attemptId}`,
        origin: "activity",
        sequence: null,
        kind: "turn.operator",
        at: stop.at,
        attemptId,
        roundId: null,
        goalId: null,
        importId: null,
        headline: "Planner",
        body: `Planner: ${message}`,
        tool: null,
        toolName: null,
        input: null,
        output: null,
        callId: null,
        outcome: null,
      },
    ];
  };

  /** The replay's items with the stop's bubble in its place by time, the rest kept in order. */
  const withStop = (items: readonly LiveItem[]): readonly LiveItem[] => {
    const [bubble] = stopBubble(items);
    if (bubble === undefined) return items;
    const at = items.findIndex((item) => item.at > bubble.at);
    return at < 0
      ? [...items, bubble]
      : [...items.slice(0, at), bubble, ...items.slice(at)];
  };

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
            items: withStop(shownOf(narration.items)),
            queued: [],
            question: null,
            at: Date.now(),
            continuation: "fresh",
          },
          floor: app.transcriptFloor ?? 0,
        },
  );
  let live = $derived<readonly LiveItem[]>(
    app.liveTargetId === app.viewTargetId ? shownOf(app.liveItems) : [],
  );

  /** What the page says when the server sent only the newest of the attempt's records. */
  const recordsMarker = (omitted: number): string =>
    omitted === 0
      ? ""
      : `This attempt's ${String(omitted)} oldest record${omitted === 1 ? " is" : "s are"} not shown: only its newest are.`;

  // Read once by the shell's session: the worker's own name is in the placeholder.
  const WORDS = {
    working: "The worker is working.",
    copyReply: "Copy the worker's reply",
    stopTurn: "",
    stopBackground: "",
    messageLabel: "Message the worker",
    sendLabel: "Send to the worker",
    sendTitle: "Send to the worker: it reads this on top of its current step",
    sendQueuedTitle:
      "Send to the worker: it reads this on top of its current step",
    countTitle: "Characters in this message",
    questionsAsked: (count: number) =>
      count === 1
        ? "The worker asks a question"
        : `The worker asks ${String(count)} questions`,
  };

  /** The box: the operator's message to the running worker, or the same box disabled. */
  let composer = $derived.by<ChatComposerSource>(() => {
    // Its worker's end_attempt ends it (fix 1, M1): blocked from then, as the server refuses.
    const over = !running || ended !== undefined;
    const blocked = over || windingDown;
    return {
      get draft() {
        return app.attemptDraft;
      },
      set draft(value: string) {
        app.attemptDraft = value;
      },
      sending: app.attemptSending,
      blocked,
      placeholder: over
        ? attempt?.parked !== undefined
          ? "This worker is parked: bit wakes it with its report's verdict"
          : "This attempt has ended"
        : windingDown
          ? "This attempt is winding down"
          : `Message ${workerName}…`,
      send: () => void app.sendAttemptMessage(),
      notices:
        app.attemptSendDetail === ""
          ? []
          : [
              {
                key: "send",
                text: app.attemptSendDetail,
                tone: "alert" as const,
                kind: "refusal" as const,
              },
            ],
    };
  });

  const session = readOnlyChat({
    groups: () =>
      readOnlyGroups({
        replay,
        live,
        conversationId: attemptId,
        routeOf: (item) => item.attemptId ?? null,
        working: running,
        agent: "worker",
        records: shownOf(narration?.records ?? []),
      }),
    label: "Worker transcript",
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
    composer: () => composer,
    footer: () => ({
      agent: workerName,
      name: (model: string) =>
        turnModelNameIn(
          app.harnesses,
          { instanceId: attempt?.pill.harness ?? null },
          model,
        ),
    }),
  });

  /**
   * The attempt whose session this one reopened (bug-forge C4): the page opens with a link to
   * it, as the conversation before this attempt's part is there.
   */
  let continued = $derived.by(() => {
    const from = attempt?.continuesAttempt ?? null;
    if (from === null || intent === undefined) return undefined;
    return {
      number: from.number,
      place: {
        kind: "attempt" as const,
        targetId: app.viewTargetId,
        attemptId: from.attemptId,
        goalId: intent.goalId,
        intentId: intent.intentId,
      },
    };
  });

  /** The verdicts its first message carried (findings loop F6c): woken, or told fresh. */
  let told = $derived(attempt?.verdictsTold ?? []);
  /** Whose session a fresh start could not reopen: a parked worker's, or a paused one's. */
  let startedFreshFrom = $derived(
    (intent?.attemptList.find((each) => each.attemptId === attempt?.resumedFrom)
      ?.parkedAt ?? null) !== null
      ? "parked"
      : "paused",
  );
  /**
   * The line that closes a parked turn (F6c §9): the worker's turn ended to wait for its
   * report's verdict, and bit parked the attempt. While it is parked the line says what it
   * waits for; once woken or released, that it was parked, and what came next.
   */
  let parkedClose = $derived.by(() => {
    if (attempt === undefined || (attempt.parkedAt ?? null) === null)
      return undefined;
    if (attempt.parked !== undefined)
      return `Parked: ${parkedWords(attempt.parked, app.openGoalView?.status, attempt.status)}`;
    const parkedTurn = parkedTurnWords(attempt.status);
    if ((attempt.resumedAs ?? null) !== null)
      return `${parkedTurn} bit woke the session with the verdict as attempt ${String(attempt.resumedAs?.number)}.`;
    if (attempt.stop !== null)
      return `${parkedTurn} You stopped it while it was parked.`;
    return `${parkedTurn} Its session was not reopened.`;
  });

  /** The intent's own page (A20), this attempt unfolded and in view: the way back. */
  let back = $derived(
    intent === undefined
      ? undefined
      : {
          kind: "intent" as const,
          targetId: app.viewTargetId,
          goalId: intent.goalId,
          intentId: intent.intentId,
        },
  );

  /** Its compactions and the settings it started under (findings loop PC), in one line. */
  let compactionLine = $derived(
    attempt === undefined
      ? undefined
      : attemptCompactionLine(attempt.compaction),
  );
  /**
   * The same line's detail, once a hand-off request reached the worker: the time is the
   * compaction bit first asked at — the goal's number — whichever request its session took,
   * that one or a later copy (PC fix 1, n1; fix 2, R2-9).
   */
  let compactionTitle = $derived.by(() => {
    const asked = attempt?.compaction?.handOffAskedAt ?? null;
    return asked === null
      ? "How often its harness compacted this session, and the goal's two compaction settings as they stood when the attempt started."
      : `bit first asked this worker to hand off at its compaction ${whenText(asked)}: its goal hands an attempt off after ${String(attempt?.compaction?.handOffAfter ?? "")} ${attempt?.compaction?.handOffAfter === 1 ? "compaction" : "compactions"}, and its session has taken the request.`;
  });

  /** The instance pill, held: what this worker runs on. */
  let pill = $derived(
    attempt === undefined ? undefined : pillParts(attempt.pill, app.harnesses),
  );

  /**
   * A message from the goal chat, the planner or bit's constraint notice (ST3c, item 14): led
   * by its sender, only its time under it.
   */
  const fromAgent = (message: string): boolean =>
    message.startsWith("Goal chat: ") ||
    message.startsWith("Planner: ") ||
    message.startsWith("Constraints: ");
</script>

{#snippet bubble(group: ChatGroup<ThreadTurn>)}
  {#if group.subject.message !== null}
    <div class="you">
      <div class="bubble"><MarkedText text={group.subject.message} /></div>
      <div class="said">
        <span class="when"
          >{fromAgent(group.subject.message)
            ? ""
            : `You${group.subject.at === null ? "" : " · "}`}{group.subject
            .at === null
            ? ""
            : clockLabel(group.subject.at)}</span
        >
        <CopyButton text={group.subject.message} label="Copy this message" />
      </div>
    </div>
  {/if}
{/snippet}

{#snippet checkNote()}
  {#if check !== undefined}
    <!-- Its model refused, or nobody could say (round workerfb1). -->
    <section
      class="end-card"
      aria-label="What was found of this run"
      data-check={attempt?.check?.answer}
    >
      <div class="check-note">
        <p>{check.line}</p>
        {#if check.quote !== ""}<p>It wrote: “{check.quote}”</p>{/if}
      </div>
    </section>
  {/if}
{/snippet}

{#snippet endCard()}
  {#if ended !== undefined}
    <!-- end_attempt (A12 W4): the one tool call drawn as a card, always last. -->
    <section class="end-card" aria-label="Ended the attempt">
      <header class="end-head">
        <IconFlag width="13" height="13" aria-hidden="true" />
        <span class="end-title">Ended the attempt</span>
        <span class="end-tool mono">end_attempt</span>
        <span class="end-time mono" title={whenText(ended.at)}
          >{clockLabel(ended.at)}</span
        >
      </header>
      <dl class="end-body">
        {#if finding !== undefined}
          <!--
            A finding intent's end (A12 W8): a result, not a verdict about a question —
            Confirmed links the finding its accepted report made; Not confirmed is ∅.
          -->
          <dt>Result</dt>
          <dd data-part="end-result">
            {#if finding.result === undefined}
              <AttemptChip label="No result" kind="paused" />
            {:else}
              <AttemptChip
                label={attemptResultLabel(finding.result) ?? ""}
                kind={finding.result === "confirmed"
                  ? "positive"
                  : finding.result === "markers_absent"
                    ? "negative"
                    : "inconclusive"}
                notConfirmed={finding.result === "markers_absent"}
              />
            {/if}
          </dd>
          {#if finding.report !== undefined && finding.report.findingId !== null}
            <dt>Finding</dt>
            <dd data-part="end-finding">
              <a
                class="end-finding"
                href={pathOf(findingPlace(finding.report.findingId))}
                data-finding={finding.report.findingId}
                onclick={(event) => {
                  if (finding?.report?.findingId == null) return;
                  if (!routedInApp(event)) return;
                  event.preventDefault();
                  void applyPlace(app, findingPlace(finding.report.findingId));
                }}>{finding.report.findingId}</a
              >
              · {intent?.question ?? ""} · revision 1
              <span class="faint"
                >· report <span class="mono">{finding.report.reportId}</span>
                · {acceptedByWords(finding.report)}</span
              >
            </dd>
          {/if}
          {#if finding.markers.length > 0}
            <dd class="wide">
              <ol class="end-markers" data-part="end-markers">
                {#each finding.markers as marker (marker.id)}
                  <li data-marker={marker.id}>
                    <span class="marker-kind"
                      >{MARKER_KIND_LABELS[marker.kind]}</span
                    >
                    <span class="declared">{marker.text}</span>
                    <span
                      class={["marker-result", marker.result]}
                      data-marker-result={marker.result}
                      >{marker.result === "not_observed"
                        ? "∅"
                        : marker.result === "observed"
                          ? "+"
                          : "?"}
                      {markerResultLabel(
                        marker.kind,
                        marker.result,
                      )}{#if marker.note != null && marker.note !== ""}: {marker.note}{/if}</span
                    >
                  </li>
                {/each}
              </ol>
            </dd>
          {/if}
          {#if ended.verdict === "inconclusive" && reasonLabel(ended.inconclusiveReason) !== undefined}
            <dt>Reason</dt>
            <dd>
              <AttemptChip
                label={reasonLabel(ended.inconclusiveReason) ?? ""}
                kind="inconclusive"
              />
            </dd>
          {/if}
        {:else}
          <dt>Verdict</dt>
          <dd>
            {#if ended.verdict === null}
              <AttemptChip label="No verdict" kind="paused" />
            {:else}
              <AttemptChip
                label={verdictLabel(ended.verdict)}
                kind={ended.verdict}
              />
              <!-- Why an Inconclusive verdict is inconclusive (findings loop F1). -->
              {#if reasonLabel(ended.inconclusiveReason) !== undefined}
                <AttemptChip
                  label={reasonLabel(ended.inconclusiveReason) ?? ""}
                  kind="none"
                />
              {/if}
            {/if}
          </dd>
        {/if}
        <!--
          The constraint an end "constraint prohibited" named (surface tree ST3b-2), as it
          reads now; one the operator deleted since has no rule left to show.
        -->
        {#if ended.constraint !== undefined}
          <dt>Blocked by</dt>
          <dd data-part="end-constraint">
            {endConstraintWords(ended.constraint)}
            <a
              class="end-constraints"
              href={pathOf(constraintsPlace)}
              onclick={(event) => {
                if (!routedInApp(event)) return;
                event.preventDefault();
                void applyPlace(app, constraintsPlace);
              }}>Constraints</a
            >
          </dd>
        {/if}
        <!--
          A fact check that disagreed with an earlier version of its fact (surface tree ST4
          fix 1): the operator changed the fact while it ran, so the fact is not marked.
        -->
        {#if ended.outdatedFactId !== undefined}
          <dt>Fact</dt>
          <dd data-part="end-outdated-fact">
            {outdatedFactLine(ended.outdatedFactId)}
            <a
              class="end-constraints"
              href={pathOf(factsPlace)}
              onclick={(event) => {
                if (!routedInApp(event)) return;
                event.preventDefault();
                void applyPlace(app, factsPlace);
              }}>Facts</a
            >
          </dd>
        {/if}
        <!--
          The worker's prose, rendered as the chat renders its replies (fix 2, N2). An end
          recorded with no reason has no Reason line at all (er, D2): never an empty one.
        -->
        {#if ended.reason.trim() !== ""}
          {#if finding === undefined || ended.verdict !== "inconclusive" || reasonLabel(ended.inconclusiveReason) === undefined}
            <dt>Reason</dt>
          {/if}
          <dd class="reason prose" data-part="end-reason">
            <Markdown text={ended.reason} />
          </dd>
        {/if}
        {#if ended.verdict !== "positive" && ended.summary !== null && ended.summary.trim() !== ""}
          <dd class="wide">
            <details class="summary" open>
              <summary>
                <span class="summary-title">Handoff summary</span>
                <span class="faint">· for the next worker</span>
              </summary>
              <div class="summary-text prose">
                <Markdown text={ended.summary} />
              </div>
            </details>
            {#if next !== undefined}
              <p class="next">Next: {next.line}</p>
            {/if}
          </dd>
        {/if}
        {#if attempt?.status === "uncertain" && (attempt.windDown?.uncertainCall ?? null) !== null}
          <!-- What made it uncertain (fix 2, N1): only a call other than its end, still in
               flight when the server stopped. -->
          <dt>Unknown</dt>
          <dd class="uncertain">
            In flight when the server stopped, outcome unknown:
            <ul>
              {#each (attempt.windDown?.uncertainCall ?? "").split("\n") as call, index (index)}
                <li class="mono"><MarkedText text={call} code /></li>
              {/each}
            </ul>
          </dd>
        {/if}
      </dl>
    </section>
  {/if}
{/snippet}

{#snippet tail(group: ChatGroup<ThreadTurn>)}
  {#if group.subject.working}
    <span class="visually-hidden" role="status">The worker is working.</span>
    {#if !group.rows.some((row) => row.write === "pending" || row.stream === "writing" || row.stream === "shortened")}
      <div class="streaming"><StreamCursor /></div>
    {/if}
  {/if}
  {#if group.key === session.groups.at(-1)?.key}
    {@render endCard()}
    {@render checkNote()}
    {#if parkedClose !== undefined && ended === undefined}
      <!-- How a parked turn closed (findings loop F6c): a line of bit's, last. -->
      <p class="parked-close" data-parked-close>
        <IconPause width="10" height="10" aria-hidden="true" />
        <span>{parkedClose}</span>
      </p>
    {/if}
  {/if}
{/snippet}

{#snippet strip()}
  <AgentPill
    name={attempt?.definitionId ?? ""}
    title="The worker definition this attempt runs as, which the planner chose. It never changes mid-attempt."
  />
  {#if pill !== undefined}
    <ModelChip
      kind="held"
      wrap
      harness={pill.harness}
      model={pill.modelId}
      modelLabel={pill.model}
      thinking={pill.thinking === "" ? undefined : pill.thinking}
      fullAccess={pill.fullAccess}
      title="What this worker runs on. It cannot be changed mid-attempt."
    />
  {/if}
{/snippet}

<div class="attempt-page">
  <header class="head">
    <div class="line">
      {#if back !== undefined}
        <a
          class="back"
          href={pathOf(back)}
          aria-label="Back to the intent"
          title="Back to the intent"
          onclick={(event) => {
            if (!routedInApp(event) || intent === undefined) return;
            event.preventDefault();
            app.openIntentPage(intent.intentId, attemptId);
          }}
        >
          <IconAngleLeft width="13" height="13" aria-hidden="true" />
        </a>
      {/if}
      <h1 class="worker">{workerName}</h1>
      {#if chip !== undefined}
        <AttemptChip label={chip.label} kind={chip.kind} />
        {#if chip.reason !== undefined}
          <!-- Why it is inconclusive (findings loop F1): the chip that gives way first. -->
          <span class="why-chip"
            ><AttemptChip label={chip.reason} kind="none" /></span
          >
        {/if}
      {/if}
      {#if attempt?.triageRunning === true}
        <!-- Its worker is inside record_observation, waiting on the triager's verdict
             (findings loop F4, A12): it is not stuck, and nothing else waits on it. -->
        <span
          class="triage-wait"
          data-triage-wait
          title="A triager session is checking the positive this worker just recorded. The worker's call returns when it answers."
          >Waiting for the triager</span
        >
      {:else if (attempt?.triage ?? []).some((claim) => claim.status === "pending" && !leftUnchecked(claim))}
        <span
          class="triage-wait pending"
          data-triage-wait="pending"
          title={(attempt?.triage ?? []).some(
            (claim) => claim.status === "pending" && claim.subject === "result",
          )
            ? "The result this attempt ended with could not be checked: it holds its intent open until you decide on the Intents tab"
            : "A positive of this attempt could not be checked: it holds its intent open until you decide on the Intents tab"}
          >Triage pending</span
        >
      {:else if (attempt?.triage ?? []).some(leftUnchecked)}
        <span
          class="triage-wait"
          data-triage-wait="unchecked"
          title={LEFT_UNCHECKED_TITLE}>Unchecked</span
        >
      {/if}
      {#if attempt !== undefined}
        <span class="elapsed mono" title={whenText(attempt.startedAt)}
          >{running ? "" : "ran "}{durationText(
            attempt.startedAt,
            attempt.endedAt ?? now,
          )}</span
        >
      {/if}
      <span class="grow"></span>
      {#if menu.length > 0}
        <MenuButton
          items={menu}
          label="Attempt actions"
          title="Attempt actions"
          align="end"
          width={280}
          triggerClass="attempt-menu"
          onpick={pick}
        >
          {#snippet trigger()}
            <IconEllipsisH width="14" height="14" aria-hidden="true" />
          {/snippet}
        </MenuButton>
      {/if}
    </div>
    {#if attempt !== undefined && intent !== undefined}
      <!-- The question gives way first, so the tail — when, why — always shows. -->
      <p class="sub">
        <span class="sub-lead">Attempt {attempt.number} on</span>
        <span class="mono question" title={intent.question}
          >{intent.question}</span
        >
        {#if subLine !== ""}<span class="sub-tail">· {subLine}</span>{/if}
      </p>
      {#if compactionLine !== undefined}
        <!-- What bit does about this session's compactions, and how many there were (PC). -->
        <p class="sub compaction" data-compaction title={compactionTitle}>
          {compactionLine}
        </p>
      {/if}
    {/if}
  </header>

  {#if continued !== undefined}
    <!-- A reopened session's earlier part is the attempt it continues (bug-forge C4). -->
    <p class="continues">
      Continues
      <a
        href={pathOf(continued.place)}
        onclick={(event) => {
          if (!routedInApp(event) || continued === undefined) return;
          event.preventDefault();
          void applyPlace(app, continued.place);
        }}>attempt {continued.number}</a
      >
      in the same session: its worker remembers that attempt's work.
      {#if told.length > 0}
        <!-- Woken with a verdict (findings loop F6c): why the session was reopened. -->
        <span data-verdict-told>{verdictsToldWords(told)}</span>
      {/if}
    </p>
  {:else if (attempt?.reopenRefused ?? null) !== null}
    <p class="continues started-fresh">
      Started fresh: the {startedFreshFrom} session could not be reopened — {attempt?.reopenRefused}.
      {#if told.length > 0}
        <span data-verdict-told>{verdictsToldWords(told)}</span>
      {/if}
    </p>
  {:else if told.length > 0}
    <!-- A fresh worker told a verdict nobody was waiting for (F6c). -->
    <p class="continues" data-verdict-told>{verdictsToldWords(told)}</p>
  {/if}
  <div class="thread">
    {#key attemptId}
      <ChatShell
        session={session as never}
        id="attempt"
        rootClass="attempt-chat"
        floating
        separator={bubble as never}
        tail={tail as never}
        {strip}
      />
    {/key}
  </div>
  <!-- Stop worker… and Resume in another worker… from the ⋯ menu (H4g's dialogs). -->
  <IntentDialogs {app} />
</div>

<style>
  /* bug-forge C4: the link to the attempt a reopened session continues, above its part. */
  .continues {
    margin: 0;
    padding: 6px 16px;
    border-bottom: 1px solid var(--border-muted);
    color: var(--text-muted);
    font-size: 12.5px;
  }
  /* A parked turn's closing line (findings loop F6c): bit's own, at the resume mark's weight. */
  .parked-close {
    display: flex;
    align-items: baseline;
    gap: 8px;
    margin: 10px 0 0;
    padding: 8px 12px;
    border: 1px solid var(--border-muted);
    border-radius: 6px;
    color: var(--text-muted);
    font-size: 12.5px;
    line-height: 18px;
  }
  .parked-close :global(svg) {
    flex: none;
    color: var(--icon-muted);
  }
  .continues a {
    color: var(--text-base);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  .attempt-page {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  /* A12 W1's header: back, the worker, its chip and time, the ⋯ menu; the sub-line under. */
  .head {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 6px;
    padding: 14px 32px 12px 24px;
    border-bottom: 1px solid var(--border-base);
  }
  .line {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .back {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 5px;
    color: var(--icon-muted);
  }
  .back:hover {
    background: var(--overlay-hover);
    color: var(--text-base);
  }
  .worker {
    margin: 0;
    color: var(--text-base);
    font: 530 16px/22px var(--font-sans);
    white-space: nowrap;
  }
  /*
   * The reason chip beside the header's chip (findings loop F1). On a narrow header it takes
   * the whole squeeze, so the verdict chip keeps its word; what is cut is whole on hover, and
   * whole on the end_attempt card below.
   */
  .why-chip {
    display: inline-flex;
    flex: 0 9999 auto;
    min-width: 0;
  }
  /* A positive with the triager, or waiting for the operator (findings loop F4). */
  .triage-wait {
    flex: none;
    padding: 0 8px;
    border: 1px dashed var(--border-base);
    border-radius: 10px;
    color: var(--text-muted);
    font: 400 11px/18px var(--font-sans);
    white-space: nowrap;
  }
  .triage-wait.pending {
    border: 1px solid var(--state-border-warning);
    color: var(--state-fg-warning);
  }
  .elapsed {
    flex: none;
    color: var(--text-faint);
    font-size: 11px;
  }
  .grow {
    flex: 1;
  }
  .sub {
    display: flex;
    gap: 4px;
    min-width: 0;
    margin: 0 0 0 34px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    white-space: nowrap;
  }
  .sub.compaction {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sub-lead,
  .sub-tail {
    flex: none;
  }
  .sub-tail {
    max-width: 60%;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .question {
    flex: 0 1 auto;
    min-width: 40px;
    overflow: hidden;
    color: var(--text-base);
    text-overflow: ellipsis;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .thread {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    padding: 0 32px 16px;
  }
  /*
    The bubble, with the shell's own measures (`ChatShell`, D3), and the sender's line under
    it. Across the whole row: a box as narrow as its words would leave the bubble in the
    middle of the column, and wrap a message that fits on one line.
  */
  .you {
    display: flex;
    flex: 1 1 100%;
    min-width: 0;
    flex-direction: column;
    align-items: flex-end;
    gap: 7px;
    padding-bottom: 8px;
  }
  .bubble {
    max-width: 560px;
    padding: 11px 14px;
    box-sizing: border-box;
    border-radius: 10px;
    background: var(--bg-layer-02);
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    text-wrap: pretty;
    /* Its line breaks are the text's (ST3c fix 1, RV-N1): a constraint notice is a list. */
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .said {
    display: flex;
    align-items: center;
    gap: 9px;
    color: var(--text-muted);
    font: 400 11px/16px var(--font-mono);
  }
  .streaming {
    margin: 6px 0;
  }
  /* W4's card: the one tool call drawn as a card. */
  .end-card {
    margin: 12px 0 8px;
    border: 1px solid var(--border-base);
    border-radius: 8px;
    background: var(--surface-base, transparent);
  }
  .end-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border-base);
    color: var(--text-base);
    font: 500 13px/18px var(--font-sans);
  }
  .end-head :global(svg) {
    color: var(--icon-muted);
  }
  .end-tool {
    color: var(--text-faint);
    font-size: 11px;
    font-weight: 400;
  }
  .end-time {
    margin-left: auto;
    color: var(--text-faint);
    font-size: 11px;
    font-weight: 400;
  }
  .end-body {
    display: grid;
    grid-template-columns: 74px 1fr;
    gap: 10px 0;
    margin: 0;
    padding: 12px 14px 14px;
    font: 400 13px/20px var(--font-sans);
  }
  .check-note {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 14px;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    overflow-wrap: anywhere;
  }
  .check-note p {
    margin: 0;
  }
  .check-note p + p {
    color: var(--text-muted);
  }
  .end-body dt {
    color: var(--text-muted);
  }
  .end-body dd {
    margin: 0;
    min-width: 0;
    color: var(--text-base);
  }
  .end-body dd.wide {
    grid-column: 2;
  }
  .end-constraints {
    margin-left: 6px;
    color: var(--text-muted);
    font-size: 12px;
  }
  .end-finding {
    color: var(--text-link, var(--text-base));
    font-family: var(--font-mono);
  }
  /* A finding intent's markers on its end card (A12 W8): kind, declared, what was seen. */
  .end-markers {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .end-markers li {
    display: grid;
    grid-template-columns: 116px 1fr;
    gap: 2px 10px;
    font: 400 12.5px/18px var(--font-sans);
  }
  .end-markers .marker-kind {
    grid-row: span 2;
    color: var(--text-muted);
  }
  .end-markers .declared {
    color: var(--text-muted);
  }
  .end-markers .marker-result {
    color: var(--text-base);
    overflow-wrap: anywhere;
  }
  .end-markers .marker-result.not_observed {
    color: var(--text-muted);
  }
  .summary {
    border: 1px solid var(--border-base);
    border-radius: 6px;
    padding: 8px 12px;
  }
  .summary summary {
    cursor: pointer;
    color: var(--text-base);
    font: 500 12px/18px var(--font-sans);
  }
  .faint {
    color: var(--text-faint);
    font-weight: 400;
  }
  .summary-text {
    margin-top: 6px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  /* A rendered paragraph keeps the card's rhythm: no margin above the first or below the last. */
  .prose :global(p) {
    margin: 0 0 6px;
  }
  .prose :global(:last-child) {
    margin-bottom: 0;
  }
  .uncertain {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .uncertain ul {
    margin: 4px 0 0;
    padding-left: 18px;
  }
  .next {
    margin: 8px 0 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
