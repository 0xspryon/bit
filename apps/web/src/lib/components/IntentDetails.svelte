<script lang="ts">
  /**
   * One intent's details on the Intents tab (goal-loop slice 5a; drawn to A9 H4–H4g in
   * bug-forge C1): Generated in, its status box, its Workers, its Attempts — each a row with
   * its chip, worker and time, and Transcript ↗ or a ⋯ menu — with what an attempt carries
   * folded under it (a stop or wind-down message, the handoff summary, steers), then its
   * History. An attempt's conversation is its own page, never drawn here.
   *
   * **The chain is drawn from the server's fields, never re-derived.** `chain` is the
   * workers in order and `chainNext` the next one while it runs; each attempt names the
   * worker it ran as (`chainIndex`). A worker's line says what became of it: the attempt it
   * ran, running now, next, or still to come.
   *
   * **An attempt's own menu** (H4g): View transcript, Stop worker… on the running attempt,
   * and Resume with Worker N… on the latest stopped, uncertain or failed one of an open
   * intent. An attempt with nothing but its transcript to offer shows Transcript ↗ (H4b).
   */
  import When from "./When.svelte";
  import { dayText } from "../dates";
  import { splitBitMessage } from "@bit/prompts";
  import { tick, untrack } from "svelte";

  import {
    SIDE_QUEST_WIDEN_HINT,
    TRIAGE_CAUSE_LABELS,
    citedRequestWords,
    isDeclinedProposal,
    type IntentView,
    type ObservationTriage,
  } from "@bit/contracts";

  import AttemptChip from "./AttemptChip.svelte";
  import Button from "./Button.svelte";
  import MenuButton from "./MenuButton.svelte";
  import IntentKindBlock from "./IntentKindBlock.svelte";
  import TriagePendingCard from "./TriagePendingCard.svelte";
  import ReportReviewFailedCard from "./ReportReviewFailedCard.svelte";
  import ReportRecords from "./ReportRecords.svelte";
  import TriageRecords from "./TriageRecords.svelte";
  import {
    attemptChip,
    attemptStateLabel,
    dimensionShort,
    durationText,
    intentActions,
    outcomeSentence,
    withReason,
    pillWords,
    ranAsPlanned,
    resumableAttempt,
    resumeWorkerIndex,
    whenText,
    workerFromText,
    suggestionWords,
    historyText,
    pillParts,
    recoveryWords,
    sideQuestMark,
    parkedWords,
    PARKED_NO_START,
    verdictsToldWords,
    type AttemptRecovery,
  } from "../goalFormat";
  import {
    IconAngleRight,
    IconBan,
    IconEllipsisH,
    IconExternal,
    IconFile,
    IconPlay,
    IconStop,
    IconUndo,
  } from "../icons";
  import { applyPlace, pathOf } from "../place";
  import { routedInApp } from "../placeLink";
  import { ATTEMPT_FOCUS_MS, type App } from "../app.svelte";

  let { app, intent, id }: { app: App; intent: IntentView; id: string } =
    $props();

  /**
   * This intent's observations with the assets each linked (goal port G1), from the goal's
   * observation digest. Read when the details open, and again when the intent's count of
   * observations moves.
   */
  let observationTotal = $derived(
    intent.attemptList.reduce(
      (total, attempt) => total + attempt.observationCount,
      0,
    ),
  );
  $effect(() => {
    const goalId = app.openGoalId;
    if (observationTotal === 0 || goalId === "") return;
    untrack(() => void app.loadGoalObservations(goalId));
  });
  let observations = $derived(
    app.goalObservations.filter(
      (observation) => observation.intentId === intent.intentId,
    ),
  );
  /** Which attempt of this intent recorded it, by number. */
  const attemptNumber = (attemptId: string): string => {
    const found = intent.attemptList.find(
      (attempt) => attempt.attemptId === attemptId,
    );
    return found === undefined ? "" : `attempt ${String(found.number)}`;
  };

  /**
   * Why an observation is contested, as a sentence (F5 review 1, L8 / M3): who dismissed
   * which attempt's result over a request it cites, and why. The result is its own
   * attempt's, or — after a pause or a Resume — that of another attempt of the same
   * harness session (F5 review 2, L5), which is then named.
   */
  const contestedWhy = (
    contested: NonNullable<ObservationTriage["contested"]>,
  ): string =>
    `${contested.decidedBy === "operator" ? "You" : "The triager"} dismissed the result ${
      contested.byAttemptId === undefined
        ? "this attempt ended with"
        : `${attemptNumber(contested.byAttemptId) || "another attempt"} ended with, in the same worker session,`
    } over a request this observation cites${contested.reason === null ? "" : `: ${contested.reason}`} The observation still stands; bit does not decide between the two checks.`;

  /** What came of a goal agent's critical request (slice 6a), in a few words. */
  const criticalOutcome = (
    request: IntentView["attemptList"][number]["criticalRequests"][number],
  ): string => {
    const stop = request.kind === "stop";
    switch (request.state) {
      case "pending":
        return "waiting on you";
      case "approved":
        // An approval bit could not confirm says so (slice 6a fix 4, F1).
        if (request.outcome?.startsWith("uncertain") === true)
          return stop
            ? "stop uncertain: bit could not confirm it was stopped"
            : "delivery uncertain: bit could not confirm it reached the worker. It may have; check the worker before approving it again";
        return stop ? "stopped by you" : "approved by you";
      case "read_only":
        return "you chose read-only instead; nothing was sent";
      case "denied":
        return stop
          ? "you did not stop it"
          : `you did not approve it; nothing was sent${request.outcome === null ? "" : ` (${request.outcome})`}`;
      case "dismissed":
        return stop
          ? "put away; nothing was stopped"
          : "put away; nothing was sent";
      case "withdrawn":
        // The stored outcome already starts "withdrawn: " (goal port P7, live): said once.
        return `withdrawn${request.outcome === null ? "" : `: ${request.outcome.replace(/^withdrawn: /, "")}`}`;
    }
  };

  /**
   * Focus on a just-started attempt once it is listed here (fix 1, L5): Resume in another
   * worker… and Start run take away the control that was pressed, and focus must land on
   * what it started rather than on the page.
   */
  $effect(() => {
    const want = app.attemptFocus;
    if (want === null || want.intentId !== intent.intentId) return;
    if (Date.now() - want.at > ATTEMPT_FOCUS_MS) {
      app.attemptFocus = null;
      return;
    }
    if (!intent.attemptList.some((each) => each.attemptId === want.attemptId))
      return;
    void tick().then(() => {
      const node = document
        .getElementById(id)
        ?.querySelector<HTMLElement>(
          `li[data-attempt="${CSS.escape(want.attemptId)}"]`,
        );
      if (node === null || node === undefined) return;
      node.focus();
      if (app.attemptFocus === want) app.attemptFocus = null;
    });
  });

  /** Ticks once a second while an attempt runs, so its duration moves. */
  let now = $state(Date.now());
  $effect(() => {
    if (!intent.attemptList.some((attempt) => attempt.status === "running"))
      return;
    const timer = setInterval(() => {
      now = Date.now();
    }, 1000);
    return () => clearInterval(timer);
  });

  /** The attempt Resume in another worker… continues from (`resumableAttempt`). */
  let resumable = $derived(resumableAttempt(intent));
  /** The intent's own suggestion, as a pill reads (goal port P6). */
  let suggested = $derived(suggestionWords(intent.suggestion, app.harnesses));

  /**
   * What a chain worker actually ran on (fix 1 nit): its latest attempt's pill, with the
   * planned one beside it when the operator's Run override changed what the chain named.
   * A field the chain left to the default is not a difference.
   */
  const ranAs = (
    index: number,
    planned: IntentView["chain"][number]["pill"],
  ): { readonly actual: string; readonly planned: string | null } | null => {
    const last = intent.attemptList
      .filter((attempt) => attempt.chainIndex === index)
      .at(-1);
    if (last === undefined) return null;
    return {
      actual: pillWords(last.pill, app.harnesses),
      planned: ranAsPlanned(planned, last.pill)
        ? null
        : pillWords(planned, app.harnesses),
    };
  };

  /** What one chain worker came to: its attempts, running, next, or to come. */
  const workerState = (index: number): string => {
    const ran = intent.attemptList.filter(
      (attempt) => attempt.chainIndex === index,
    );
    const running = ran.find((attempt) => attempt.status === "running");
    if (running !== undefined) return "running now";
    const last = ran.at(-1);
    if (last !== undefined) {
      // Only the label's own first letter: a planner's two-word reason keeps its case
      // ("stopped by planner · Looping", goal port B1, live).
      const label = attemptStateLabel(last);
      return `${label.charAt(0).toLowerCase()}${label.slice(1)}`;
    }
    if (intent.status === "claimed" && intent.chainNext === index)
      return "next";
    return intent.status === "claimed" || intent.status === "open"
      ? "queued"
      : "not run";
  };

  let goalOpen = $derived(
    app.openGoalView !== undefined &&
      (app.openGoalView.status === "running" ||
        app.openGoalView.status === "paused"),
  );
  let goalRunning = $derived(app.openGoalView?.status === "running");
  let outcome = $derived(outcomeSentence(intent));
  /**
   * The open question it answers (fun, R1-L7): its words and the node it is about, from the
   * goal's observations; a question they no longer list reads by its address.
   */
  let answers = $derived.by(() => {
    const address = intent.addressesDimension;
    if (address === null) return undefined;
    for (const observation of app.goalObservations) {
      const found = observation.untestedDimensions.find(
        (dimension) => dimension.address === address,
      );
      if (found !== undefined) return { text: found.text, about: found.about };
    }
    return { text: dimensionShort(address), about: undefined };
  });

  /** The round that drafted it, by number, from the goal's rounds (H4: "Round 4 · Main agent"). */
  let generatedIn = $derived.by(() => {
    // A draft the main agent closed was never promoted: its round is the closure's.
    const roundId = intent.promotion?.roundId ?? intent.closure?.roundId;
    if (roundId === undefined) return "You";
    const round = app.planRounds.find((each) => each.roundId === roundId);
    return round === undefined
      ? "A planner round · Main agent"
      : `Round ${String(round.number)} · Main agent`;
  });

  /**
   * The attempts a closing main agent cited (A9 H4d2, bug-forge C1 fix 1, M3), looked up
   * across the goal's intents — they are usually another intent's. One it cannot find (the
   * list not read yet, or an attempt of another goal) is still listed, by its transcript.
   */
  let cited = $derived(
    (intent.closure?.attemptIds ?? []).map((attemptId) => {
      for (const each of app.intents) {
        const attempt = each.attemptList.find(
          (candidate) => candidate.attemptId === attemptId,
        );
        if (attempt !== undefined) return { attemptId, attempt, of: each };
      }
      return { attemptId, attempt: undefined, of: undefined };
    }),
  );
  /** The closing round, by number: "Main agent, round 4". */
  let closedInRound = $derived.by(() => {
    const roundId = intent.closure?.roundId;
    const round = app.planRounds.find((each) => each.roundId === roundId);
    return round === undefined ? "" : `, round ${String(round.number)}`;
  });
  /**
   * The chip a running attempt's newest report gives it (findings loop F6b-2, A9b K3b and
   * K3c): Being triaged, Under review, Fixing report; a review that failed is Review
   * failed in warning, whether or not its worker still runs.
   */
  const reportChip = (
    attempt: (typeof intent.attemptList)[number],
  ): { readonly label: string; readonly tone: string } | undefined => {
    const newest = (intent.reports ?? [])
      .filter((report) => report.attemptId === attempt.attemptId)
      .at(-1);
    if (newest === undefined) return undefined;
    if (newest.state === "review_failed")
      return {
        label: newest.stage === "triage" ? "Triage failed" : "Review failed",
        tone: "pending",
      };
    if (attempt.status !== "running") return undefined;
    switch (newest.state) {
      case "received":
      case "triaging":
        return { label: "Report being triaged", tone: "" };
      case "reviewing":
        return { label: "Under review", tone: "" };
      case "returned":
      case "dismissed":
        return { label: "Fixing report", tone: "" };
      default:
        return undefined;
    }
  };

  /** Proposed by the planner as a side-quest (findings loop F8b), with its why. */
  let sideQuest = $derived(sideQuestMark(intent));
  /** Reopen in the box (H4d2) only where the row's menu offers it too. */
  let canReopen = $derived(
    intentActions(
      intent.status,
      goalRunning,
      goalOpen,
      resumable !== undefined,
    ).includes("reopen"),
  );
  const reopen = async (): Promise<void> => {
    await app.moveIntent(intent.intentId, "reopen");
    await tick();
    document
      .querySelector<HTMLElement>(
        `tr[data-intent="${CSS.escape(intent.intentId)}"] .row-menu`,
      )
      ?.focus();
  };

  /**
   * An attempt's worker transcript (bug-forge C3, A12): under its goal and intent,
   * `…/goals/<g>/intents/<i>/attempts/<a>`.
   */
  const transcriptPlace = (
    attemptId: string,
    /** The intent it ran under: a cited attempt is usually another intent's. */
    of: string | undefined = intent.intentId,
  ) =>
    of === undefined
      ? { kind: "attempt" as const, targetId: app.viewTargetId, attemptId }
      : {
          kind: "attempt" as const,
          targetId: app.viewTargetId,
          attemptId,
          goalId: app.openGoalId,
          intentId: of,
        };
  const openTranscript = (attemptId: string, of?: string): void => {
    void applyPlace(app, transcriptPlace(attemptId, of ?? intent.intentId));
  };

  /**
   * Whose session a fresh start could not reopen (bug-forge C4, F6c): the parked worker's
   * when the attempt it continues from was parked, else the paused one's.
   */
  const startedFreshFrom = (
    attempt: IntentView["attemptList"][number],
  ): "parked" | "paused" =>
    (intent.attemptList.find((each) => each.attemptId === attempt.resumedFrom)
      ?.parkedAt ?? null) !== null
      ? "parked"
      : "paused";

  /** What an attempt's ⋯ menu offers (H4g), View transcript first. */
  const attemptMenu = (
    attempt: IntentView["attemptList"][number],
  ): readonly { id: string; label: string; hint?: string }[] => [
    ...(attempt.startRefusal === null
      ? [{ id: "transcript", label: "View transcript" }]
      : []),
    // A parked worker (findings loop F6c) is stopped as a running one is: it holds the
    // intent, and stopping it is how the intent is handed to another worker.
    ...((attempt.status === "running" || attempt.parked !== undefined) &&
    goalOpen
      ? [{ id: "stop", label: "Stop worker…" }]
      : []),
    ...(resumable?.attemptId === attempt.attemptId && goalRunning
      ? [
          {
            id: "resume",
            label: `Resume with Worker ${String(resumeWorkerIndex(intent, attempt) + 1)}…`,
            hint: "A new worker continues from where this attempt left off.",
          },
        ]
      : []),
  ];
  const pickAttempt = (
    attempt: IntentView["attemptList"][number],
    id: string,
  ): void => {
    if (id === "transcript") openTranscript(attempt.attemptId);
    else if (id === "stop")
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
   * The worker still to come (H4b's "Next · Queued"): the chain's next one while it runs,
   * or on an open intent the first worker no attempt has run yet. `undefined` for none.
   */
  let nextWorker = $derived.by(() => {
    if (intent.status !== "open" && intent.status !== "claimed")
      return undefined;
    if (intent.attemptList.length === 0) return undefined;
    const index =
      intent.chainNext ??
      intent.chain.findIndex(
        (_, at) =>
          !intent.attemptList.some((attempt) => attempt.chainIndex === at),
      );
    if (index < 0 || index >= intent.chain.length) return undefined;
    if (
      intent.attemptList.some(
        (attempt) =>
          attempt.chainIndex === index && attempt.status === "running",
      )
    )
      return undefined;
    const worker = intent.chain[index];
    return worker === undefined ? undefined : { index, worker };
  });
  /** A worker's thinking and access, as one cell says them: "Default · full access". */
  const thinkingWords = (parts: {
    readonly thinking: string;
    readonly fullAccess: boolean;
  }): string =>
    [parts.thinking, parts.fullAccess ? "full access" : ""]
      .filter((word) => word !== "")
      .join(" · ");

  /** What startup recovery did with an attempt, if the target's view lists it (M1). */
  const recoveryOf = (attemptId: string): AttemptRecovery | undefined =>
    app.liveRecoveries.find((recovery) => recovery.attemptId === attemptId);

  /** The newest attempt with a stored handoff summary: its summary is drawn open (H4b). */
  let latestHandoffId = $derived(
    intent.attemptList.findLast(
      (attempt) =>
        attempt.handoff?.state === "stored" && attempt.handoff.summary !== null,
    )?.attemptId,
  );
  let lastHandoff = $derived(
    intent.attemptList.at(-1)?.handoff?.state === "stored",
  );

  /**
   * The chain worker's own definition, when the attempt ran as another one (slice 5b fix 1,
   * M1: Resume in another worker… "Runs as"); `undefined` when it ran as its own.
   */
  const plannedDefinition = (
    attempt: IntentView["attemptList"][number],
  ): string | undefined => {
    const own =
      attempt.chainIndex === null
        ? undefined
        : intent.chain[attempt.chainIndex]?.definitionId;
    return own === undefined || own === attempt.definitionId ? undefined : own;
  };
</script>

<div class="details" {id}>
  <p class="generated">
    <span class="faint">Generated in</span>
    <span class="mono strong">{generatedIn}</span>
    <!-- A closed draft's note is its closure's reason (`close_draft` stores both), which the
         Closed by planner box below quotes: said once, there (bug-forge C1 fix 2, nit). -->
    {#if intent.promotion?.note != null && intent.promotion.note !== "" && !(intent.status === "closed_by_planner" && intent.closure?.reason === intent.promotion.note)}
      <span class="faint">· {intent.promotion.note}</span>
    {/if}
    {#if intent.status === "claimed" && intent.claimedByAttemptId !== null}
      {@const holder = intent.attemptList.find(
        (attempt) => attempt.attemptId === intent.claimedByAttemptId,
      )}
      {#if holder !== undefined && intent.parked !== undefined}
        <!-- Its worker is parked (findings loop F6c): it holds the intent, and waits. -->
        <span class="faint" data-parked-holder
          >· held by Worker {(holder.chainIndex ?? 0) + 1}, parked {durationText(
            intent.parked.since,
            now,
          )} ago</span
        >
      {:else if holder !== undefined}
        <span class="faint"
          >· claimed by Worker {(holder.chainIndex ?? 0) + 1}, {durationText(
            holder.startedAt,
            now,
          )} ago</span
        >
      {/if}
    {/if}
  </p>
  {#if intent.nodes.length > 0}
    <!-- The surface nodes it is about (surface tree ST2), as plain paths, with a mark
         between two: an operation's path starts with its method, so with a gap alone
         "…/orders GET shop…" read as one path (ST2 review 1, N8). -->
    <p class="generated" data-intent-nodes>
      <span class="faint">{intent.nodes.length === 1 ? "Node" : "Nodes"}</span>
      {#each intent.nodes as path, index (path)}
        {#if index > 0}{" "}<span class="faint node-mark" aria-hidden="true"
            >·</span
          >{" "}{/if}
        <span class="mono node-path">{path}</span>
      {/each}
    </p>
  {/if}

  {#if answers !== undefined}
    <!-- The open question it answers, in the worker's words, and the node that question is
         about (fun, R1-L7): the row's summary line gives the words way first, so a question
         of real length leaves no room there for its node. -->
    <p class="generated" data-intent-question>
      <span class="faint">Answers</span>
      <span class="question-text">{answers.text}</span>
      {#if answers.about !== undefined}
        <span class="faint">about</span>
        <span class="mono node-path">{answers.about}</span>
      {/if}
    </p>
  {/if}

  {#if sideQuest !== undefined && intent.status !== "proposed" && intent.status !== "rejected"}
    <!-- An approved side-quest (findings loop F8b): the goal's definition may need widening. -->
    <p class="box side-quest widen" data-side-quest-widen>
      {SIDE_QUEST_WIDEN_HINT}
    </p>
  {/if}
  {#if intent.status === "proposed" && sideQuest !== undefined}
    <!-- A side-quest (findings loop F8b): outside the goal's objective, the planner's why. -->
    <div class="box side-quest" data-side-quest-box>
      <strong>Side-quest · waiting for your approval</strong>
      <p>
        The planner proposed it as outside this goal's objective: {sideQuest.why}
      </p>
      <p>
        Approve it from the row's actions and it opens in this goal; Decline it
        with a reason if it should not be tested here.
      </p>
    </div>
  {:else if intent.status === "proposed"}
    <div class="box">
      <strong>Waiting for your approval</strong>
      <p>
        {intent.promotion?.approvalReason ??
          "The goal asks for approval on every new intent."} Approve it from the row's
        actions and the loop runs it; Decline it if it should not be tested.
      </p>
    </div>
  {:else if intent.status === "rejected" && intent.rejection !== null}
    <div class="box">
      <strong
        >{isDeclinedProposal(intent) ? "Declined" : "Rejected"} by you · not to be
        tested{sideQuest === undefined ? "" : " · side-quest"}</strong
      >
      <p>{intent.rejection.reason}</p>
    </div>
  {:else if intent.status === "closed_by_planner" && intent.closure !== null}
    {@const closure = intent.closure}
    <!-- A9 H4d2: the main agent's call, credited to it, with Reopen in the box. -->
    <div class="box closed">
      <strong class="box-head"
        ><IconBan width="11" height="11" /> Closed by planner · cites {closure
          .attemptIds.length === 1
          ? "1 attempt"
          : `${String(closure.attemptIds.length)} attempts`}</strong
      >
      <p>
        “{closure.reason}” — Main agent{closedInRound}.{closure.conditions ===
        ""
          ? ""
          : ` Under: ${closure.conditions}.`} This is the planner's call, not a test
        result of this intent.
        {#if canReopen}<em>Reopen</em> makes it eligible, so a worker tests it — for
          example under other conditions.{/if}
      </p>
      {#if canReopen}
        <div class="box-actions">
          <Button variant="outline" size="sm" onclick={() => void reopen()}>
            <IconUndo width="11" height="11" />
            Reopen
          </Button>
        </div>
      {/if}
    </div>
  {:else if outcome !== null}
    <div class={["box", intent.status]}>
      <strong>{outcome}</strong>
    </div>
  {/if}

  <!-- What its kind carries (findings loop F5, A9b K2–K4): a finding intent's claim, its
       markers before and after a worker reported them, and what it builds on. -->
  <IntentKindBlock
    {intent}
    onopen={(intentId) => (app.intentExpanded = intentId)}
  />

  {#if (intent.triagePending ?? []).length > 0}
    <!-- Positives nobody has checked (findings loop F4, A9b K6): each holds the intent open. -->
    <section class="block triage-pending">
      {#each intent.triagePending ?? [] as triage (triage.triageId)}
        <TriagePendingCard
          {app}
          {triage}
          workerRunning={intent.attemptList.some(
            (attempt) =>
              attempt.attemptId === triage.attemptId &&
              attempt.status === "running",
          )}
        />
      {/each}
    </section>
  {/if}

  {#if (intent.reportsWaiting ?? []).length > 0}
    <!-- Reports whose review failed (findings loop F6b-1): each waits for the operator. -->
    <section class="block triage-pending">
      {#each intent.reportsWaiting ?? [] as report (report.reportId)}
        {@const by = intent.attemptList.find(
          (attempt) => attempt.attemptId === report.attemptId,
        )}
        <ReportReviewFailedCard
          {app}
          {report}
          worker={by === undefined || by.chainIndex === null
            ? "the worker"
            : `Worker ${String(by.chainIndex + 1)}`}
        />
      {/each}
    </section>
  {/if}

  {#if intent.status === "closed_by_planner" && cited.length > 0}
    <section class="block">
      <h3>Cited attempts · and the conditions they tested</h3>
      <ol class="attempts">
        {#each cited as each (each.attemptId)}
          {@const chip =
            each.attempt === undefined ? undefined : attemptChip(each.attempt)}
          <li class="attempt cited" data-cited={each.attemptId}>
            <div class="attempt-row line">
              <span class="label mono"
                >{each.attempt === undefined
                  ? "Attempt"
                  : `Attempt ${String(each.attempt.number)}`}</span
              >
              <span class="chip-cell"
                >{#if chip !== undefined}<AttemptChip
                    label={chip.label}
                    kind={chip.kind}
                  />{/if}</span
              >
              {#if chip?.reason !== undefined}
                <span class="why" title={chip.reason}>{chip.reason}</span>
              {/if}
              <span
                class="who"
                title={each.attempt === undefined
                  ? ""
                  : `${each.attempt.conditions === "" ? "" : `${each.attempt.conditions} · `}${pillWords(each.attempt.pill, app.harnesses)}`}
              >
                {#if each.attempt !== undefined && each.attempt.conditions !== ""}{each
                    .attempt.conditions}<span class="faint">{" · "}</span
                  >{/if}<span class="faint" title={each.of?.question ?? ""}
                  >{each.of === undefined
                    ? "an attempt this page has not read"
                    : each.of.intentId === intent.intentId
                      ? "of this intent"
                      : "of another intent"}</span
                >{#if each.attempt !== undefined}<span class="faint"
                    >{" · "}</span
                  ><span class="mono faint"
                    >{pillWords(each.attempt.pill, app.harnesses)}</span
                  >{/if}
              </span>
              <span
                class="time mono"
                title={each.attempt === undefined
                  ? ""
                  : whenText(each.attempt.startedAt)}
                >{each.attempt === undefined
                  ? ""
                  : durationText(
                      each.attempt.startedAt,
                      each.attempt.endedAt ?? now,
                    )}</span
              >
              <a
                class="transcript-link"
                href={pathOf(
                  transcriptPlace(each.attemptId, each.of?.intentId),
                )}
                aria-label="Transcript of the cited {each.attempt === undefined
                  ? 'attempt'
                  : `attempt ${String(each.attempt.number)}`}"
                onclick={(event) => {
                  if (!routedInApp(event)) return;
                  event.preventDefault();
                  openTranscript(each.attemptId, each.of?.intentId);
                }}>Transcript <IconExternal width="9" height="9" /></a
              >
            </div>
          </li>
        {/each}
      </ol>
    </section>
  {/if}

  {#if intent.status !== "closed_by_planner" && intent.status !== "rejected"}
    <section class="block">
      <h3>
        {intent.chain.length > 1
          ? "Workers · they run one after another"
          : "Workers"}
      </h3>
      {#if suggested !== null}
        <!-- The intent's own suggestion (goal port P6): what its goal-default worker runs on. -->
        <p class="suggested">
          Suggested for this intent: <span class="mono">{suggested}</span>
          {#if intent.suggestion.instanceId !== null}
            — the goal's default worker runs there.
          {/if}
        </p>
      {/if}
      {#if intent.workerSkills.length > 0}
        <!-- The worker skills chosen for it (findings loop F3): each of its workers is
             handed these. A plain line of names until the proper design (A9b K2). -->
        <p class="suggested" data-worker-skills>
          Skills: <span class="mono">{intent.workerSkills.join(", ")}</span>
        </p>
      {/if}
      <ol class="workers">
        {#each intent.chain as worker, index (index)}
          {@const ran = ranAs(index, worker.pill)}
          {@const last = intent.attemptList
            .filter((attempt) => attempt.chainIndex === index)
            .at(-1)}
          {@const parts = pillParts(last?.pill ?? worker.pill, app.harnesses)}
          <li class={["worker", intent.chainNext === index && "next"]}>
            <span class="number mono">{index + 1}</span>
            <span class="harness">
              {parts.harness}
              {#if worker.definitionId !== "worker"}
                <!-- A custom worker definition it runs as (slice 5b); bit's goes unnamed. -->
                <span class="definition mono">{worker.definitionId}</span>
              {/if}
            </span>
            <!-- At tablet width each cell keeps one line and gives way with an
                 ellipsis, its whole text on hover (bug-forge C1 fix 1, L6). -->
            <span class="model-cell">
              <span class="model mono" title={parts.modelId}>{parts.model}</span
              >
              {#if ran?.planned != null}<span
                  class="planned"
                  title="planned: {ran.planned}">planned: {ran.planned}</span
                >{/if}
            </span>
            <span class="thinking" title={thinkingWords(parts)}
              >{thinkingWords(parts)}</span
            >
            <span class="from-cell"
              ><span class="from"
                >{workerFromText(worker, intent.suggestion)}</span
              >
              <span class="state">· {workerState(index)}</span
              >{#if worker.why}<span class="why">
                  · “{worker.why}”</span
                >{/if}</span
            >
          </li>
        {/each}
      </ol>
    </section>
  {/if}

  {#if intent.attemptList.length > 0}
    <section class="block">
      <h3>Attempts</h3>
      <ol class="attempts">
        {#if nextWorker !== undefined}
          <li class="attempt-row next-row">
            <span class="label mono">Next</span>
            <span class="chip-cell"
              ><AttemptChip label="Queued" kind="queued" /></span
            >
            <span class="who"
              >Worker {nextWorker.index + 1}{" "}<span class="faint">·</span
              >{" "}<span class="mono faint"
                >{pillWords(nextWorker.worker.pill, app.harnesses)}</span
              >{#if lastHandoff}<span class="faint">
                  · continues from the handoff summary</span
                >{/if}</span
            >
            <span class="time"></span>
          </li>
        {/if}
        {#each [...intent.attemptList].reverse() as attempt (attempt.attemptId)}
          {@const chip = attemptChip(attempt)}
          {@const menu = attemptMenu(attempt)}
          <li
            class={["attempt", attempt.status === "running" && "live"]}
            data-attempt={attempt.attemptId}
            tabindex="-1"
            aria-label="Attempt {attempt.number}"
          >
            <div class="attempt-row line">
              <span class="label mono">Attempt {attempt.number}</span>
              <span class={["chip-cell", chip.kind === "parked" && "wide"]}
                ><AttemptChip label={chip.label} kind={chip.kind} /></span
              >
              <!-- Why its Inconclusive verdict is inconclusive (findings loop F1): its own
                   cell beside the chip, cut only after the worker and pill have given way. -->
              {#if chip.reason !== undefined}
                <span class="why" title={chip.reason}>{chip.reason}</span>
              {/if}
              <!-- A positive of it nobody has checked (findings loop F4): the triager
                   has it now, or it waits for the operator. -->
              {#if attempt.triageRunning === true}
                <span
                  class="triage-chip"
                  title="Its worker waits inside record_observation while the triager checks a positive"
                  >Waiting for the triager</span
                >
              {:else if (attempt.triage ?? []).some((claim) => claim.status === "pending")}
                <span
                  class="triage-chip pending"
                  title={(attempt.triage ?? []).some(
                    (claim) =>
                      claim.status === "pending" && claim.subject === "result",
                  )
                    ? "The result this attempt ended with could not be checked: it holds the intent open"
                    : "A positive of this attempt could not be checked: it holds the intent open"}
                  >Triage pending</span
                >
              {/if}
              {#if reportChip(attempt) !== undefined && attempt.parked === undefined}
                <!-- Where its newest report stands while it runs (F6b-2, A9b K3b/K3c). A
                     parked attempt's own chip already says who has the report (F6c). -->
                <span
                  class={["triage-chip", reportChip(attempt)?.tone]}
                  data-report-chip>{reportChip(attempt)?.label}</span
                >
              {/if}
              <span
                class="who"
                title="{chip.lead === ''
                  ? ''
                  : `${chip.lead} · `}{attempt.chainIndex === null
                  ? 'Worker'
                  : `Worker ${String(attempt.chainIndex + 1)}`} · {pillWords(
                  attempt.pill,
                  app.harnesses,
                )}"
              >
                {#if chip.lead !== ""}{chip.lead}<span class="faint"
                    >{" · "}</span
                  >{/if}{attempt.chainIndex === null
                  ? "Worker"
                  : `Worker ${String(attempt.chainIndex + 1)}`}{" "}<span
                  class="faint">·</span
                >{" "}
                {#if attempt.definitionId !== "worker" || plannedDefinition(attempt) !== undefined}
                  <!-- The definition it ran as (slice 5b fix 1, M1), with the chain
                       worker's own when Resume ran it as another. -->
                  <span class="mono definition-ran">{attempt.definitionId}</span
                  >
                  {#if plannedDefinition(attempt) !== undefined}
                    <span class="planned mono"
                      >planned: {plannedDefinition(attempt)}</span
                    >
                  {/if}
                  <span class="faint">·</span>
                {/if}
                <span class="mono faint"
                  >{pillWords(attempt.pill, app.harnesses)}</span
                >
                {#if attempt.startedAutomatically === true}
                  <span class="faint">· started automatically</span>
                {/if}
                {#if (attempt.continuesAttempt ?? null) !== null}
                  <!-- It reopened that attempt's harness session (bug-forge C4). -->
                  <span class="faint"
                    >· continues attempt {attempt.continuesAttempt?.number} in the
                    same session</span
                  >
                {:else if attempt.resumedFrom !== null}
                  {@const from = intent.attemptList.find(
                    (each) => each.attemptId === attempt.resumedFrom,
                  )}
                  <span class="faint"
                    >· resumed from {from === undefined
                      ? attempt.resumedFrom
                      : `attempt ${String(from.number)}`}</span
                  >
                {/if}
              </span>
              <span class="time mono" title={whenText(attempt.startedAt)}
                >{durationText(attempt.startedAt, attempt.endedAt ?? now)}</span
              >
              {#if menu.length > 1}
                <MenuButton
                  label="More actions for attempt {attempt.number}"
                  title="More actions"
                  triggerClass="attempt-menu"
                  align="end"
                  width={260}
                  items={menu}
                  onpick={(picked) => pickAttempt(attempt, picked)}
                >
                  {#snippet trigger()}
                    <IconEllipsisH width="14" height="14" />
                  {/snippet}
                  {#snippet icon(item)}
                    {#if item.id === "transcript"}<IconFile
                        width="11"
                        height="11"
                      />{:else if item.id === "stop"}<IconStop
                        width="9"
                        height="9"
                      />{:else}<IconPlay width="9" height="9" />{/if}
                  {/snippet}
                </MenuButton>
              {:else if menu.length === 1}
                <a
                  class="transcript-link"
                  href={pathOf(transcriptPlace(attempt.attemptId))}
                  aria-label="Transcript of attempt {attempt.number}"
                  onclick={(event) => {
                    if (!routedInApp(event)) return;
                    event.preventDefault();
                    openTranscript(attempt.attemptId);
                  }}>Transcript <IconExternal width="9" height="9" /></a
                >
              {:else}
                <span class="menu-gap"></span>
              {/if}
            </div>

            <div class="under">
              {#if chip.reason !== undefined}
                <!-- The same reason on a line of its own, where the row is too narrow for
                     its cell (a tablet with the side rail open): one of the two shows. -->
                <p class="quiet why-line">Inconclusive: {chip.reason}</p>
              {/if}
              {#if recoveryOf(attempt.attemptId) !== undefined}
                {@const recovery = recoveryOf(attempt.attemptId)}
                <!-- What startup recovery did with it (bug-forge C1 fix 1, M1): the
                     records bar's notice, on the attempt it is about. -->
                <p class="quiet recovery-line" data-recovery={recovery?.status}>
                  {recovery === undefined ? "" : recoveryWords(recovery)}
                </p>
              {:else if attempt.status === "uncertain" && intent.attemptList.at(-1)?.attemptId === attempt.attemptId && (intent.status === "open" || intent.status === "claimed")}
                <!-- Parked now (F6c fix 1, n6): neither Resume nor Reopen is open to it —
                     the parked line below says what happens, and what Stop does. -->
                <p class="quiet recovery-line" data-recovery="uncertain">
                  bit could not learn how this attempt ended.{attempt.parked ===
                  undefined
                    ? " Resume it with a worker, or Reopen the intent."
                    : ""}
                </p>
              {/if}
              {#if attempt.parked !== undefined}
                <!-- Parked on its report (findings loop F6c): what it waits for, and why
                     nothing else can be started on the intent meanwhile. -->
                <p class="quiet parked-line" data-parked={attempt.parked.with}>
                  {parkedWords(
                    attempt.parked,
                    app.openGoalView?.status,
                    attempt.status,
                  )}
                  {goalRunning ? PARKED_NO_START : ""}
                </p>
              {/if}
              {#if (attempt.verdictsTold ?? []).length > 0}
                <!-- The verdict its first message carried (F6c): the parked session bit
                     woke, or a fresh worker told in its place. -->
                <p class="quiet verdict-told" data-verdict-told>
                  {verdictsToldWords(attempt.verdictsTold ?? [])}
                </p>
              {/if}
              {#if (attempt.reopenRefused ?? null) !== null}
                <!-- Resume could not reopen the paused session (bug-forge C4), or a wake
                     the parked one (F6c). -->
                <p class="quiet started-fresh">
                  Started fresh: the {startedFreshFrom(attempt)} session could not
                  be reopened — {attempt.reopenRefused}.
                </p>
              {/if}
              {#if (attempt.resumedAs ?? null) !== null}
                <p class="quiet resumed-as">
                  Resumed as attempt {attempt.resumedAs?.number} in the same session.
                </p>
              {/if}
              {#if (attempt.folder ?? null) !== null}
                <!-- Where its session ran (goal port W1). -->
                <p class="quiet folder-line">
                  Folder <span class="mono folder">{attempt.folder}</span>
                </p>
              {/if}
              {#if attempt.conditions !== ""}
                <p class="quiet">Conditions: {attempt.conditions}</p>
              {/if}
              {#if attempt.stop !== null && attempt.stop.by === "planner" && (attempt.stop.message ?? "") !== ""}
                <!-- A planner round's stop (slice 6c, H4g): the message in full, folded. -->
                <details class="fold stop-message">
                  <summary
                    ><IconAngleRight width="10" height="10" /> Stop message to the
                    worker{" "}<span class="faint"
                      >· from the planner{attempt.stop.roundNumber == null
                        ? ""
                        : ` · round ${String(attempt.stop.roundNumber)}`} · <When
                        at={attempt.stop.at}
                      /></span
                    ></summary
                  >
                  <p class="body">{attempt.stop.message}</p>
                </details>
              {:else if attempt.stop !== null && attempt.stop.by !== "planner"}
                <p class="quiet stop-line">
                  Stopped by you{attempt.stop.atGoalAgentRequest === true
                    ? " at the goal agent's request"
                    : attempt.stop.reason === null
                      ? ""
                      : ` — “${attempt.stop.reason}”`}, <When
                    at={attempt.stop.at}
                  />.
                </p>
                {#if attempt.stop.atGoalAgentRequest === true && (attempt.stop.goalAgentReason ?? "") !== ""}
                  <!-- The goal agent's reason (slice 6a fix 4, L5). -->
                  <p class="quiet stop-reason">
                    Its reason: {attempt.stop.goalAgentReason}
                  </p>
                {/if}
              {/if}
              {#if attempt.windDown != null && attempt.stop === null}
                {@const wind = attempt.windDown}
                <!-- Its goal's wind-down (slice 6d, phase B): what happened, and the request in full. -->
                <p class="quiet">
                  {wind.why === "paused"
                    ? "The goal was paused"
                    : wind.why === "ended"
                      ? "The goal was ended"
                      : "The goal was completed"}: asked to wind down <When
                    at={wind.at}
                  />{attempt.status === "running"
                    ? ". It is wrapping up."
                    : wind.forceStoppedAt !== null
                      ? `, force-stopped ${dayText(wind.forceStoppedAt)} when its window ran out.`
                      : (wind.end ?? null) === "server_stopped"
                        ? ". The server stopped while it wound down, before it answered."
                        : (wind.end ?? null) === "lost"
                          ? ". Its session ended while it wound down, before it answered."
                          : (wind.end ?? null) === "stopped"
                            ? ". It was stopped before it answered."
                            : ". It wrapped up in time."}
                  {#if attempt.status !== "running" && wind.why === "paused"}The
                    intent keeps its place for the next attempt.{/if}
                </p>
                {#if (wind.refused ?? null) !== null}
                  <p class="quiet">
                    Its harness would not take the request: {wind.refused}
                  </p>
                {/if}
                {#if wind.uncertainCall !== null}
                  <div class="quiet uncertain-calls">
                    In flight when it was stopped, outcome unknown:
                    <ul>
                      {#each wind.uncertainCall.split("\n") as call, index (index)}
                        <li class="mono">{call}</li>
                      {/each}
                    </ul>
                  </div>
                {:else if (wind.end ?? null) === "server_stopped" || (wind.end ?? null) === "lost"}
                  <p class="quiet">
                    Whether its last tool calls took effect is unknown.
                  </p>
                {/if}
                {#if wind.message !== ""}
                  <details class="fold stop-message">
                    <summary
                      ><IconAngleRight width="10" height="10" /> Wind-down request
                      to the worker{" "}<span class="faint"
                        >· from bit · <When at={wind.at} /></span
                      ></summary
                    >
                    <p class="body">
                      {splitBitMessage(wind.message)?.framing ?? wind.message}
                    </p>
                  </details>
                {/if}
              {/if}
              {#if attempt.startRefusal !== null}
                <p class="quiet">Could not start: {attempt.startRefusal}</p>
              {:else if attempt.failure !== null}
                <p class="quiet">Failed: {attempt.failure}</p>
              {/if}
              {#if attempt.handoff !== null}
                {#if attempt.handoff.state === "stored" && attempt.handoff.summary !== null}
                  <!-- The newest summary is open (H4b): the note the next worker starts from. -->
                  <details
                    class="fold boxed handoff"
                    open={attempt.attemptId === latestHandoffId}
                  >
                    <summary
                      ><IconAngleRight width="10" height="10" /> Handoff summary{" "}<span
                        class="faint"
                        >· written by Worker {(attempt.chainIndex ?? 0) + 1} for the
                        next worker</span
                      ></summary
                    >
                    <p class="body">{attempt.handoff.summary}</p>
                  </details>
                {:else if attempt.handoff.state === "pending"}
                  <p class="quiet" role="status">
                    Writing its handoff summary for the next worker…
                  </p>
                {:else if attempt.handoff.state === "missing"}
                  <p class="quiet">
                    No handoff summary: {attempt.handoff.reason ??
                      "none was written"}. The next worker reads this attempt
                    itself.
                  </p>
                {/if}
              {/if}
              {#if (intent.reports ?? []).some((report) => report.attemptId === attempt.attemptId)}
                <!-- Its reports and where each went (findings loop F6b-2, A9b K3b–K3c). -->
                <ReportRecords
                  reports={(intent.reports ?? []).filter(
                    (report) => report.attemptId === attempt.attemptId,
                  )}
                  failed={intent.reportsWaiting ?? []}
                  {now}
                  worker={attempt.chainIndex === null
                    ? "The worker"
                    : `Worker ${String(attempt.chainIndex + 1)}`}
                  workerRunning={attempt.status === "running"}
                  parkedOn={intent.parked?.reportId}
                  findingPlace={(findingId) => ({
                    kind: "finding",
                    targetId: app.viewTargetId,
                    findingId,
                  })}
                  openFinding={(findingId, event) => {
                    if (!routedInApp(event)) return;
                    event.preventDefault();
                    void applyPlace(app, {
                      kind: "finding",
                      targetId: app.viewTargetId,
                      findingId,
                    });
                  }}
                />
              {/if}
              {#if (attempt.triage ?? []).length > 0}
                <!-- Its positives and what the triager made of each (F4, A9b K7). A
                     dismissed one is listed here and nowhere else. -->
                <TriageRecords
                  claims={attempt.triage ?? []}
                  {now}
                  worker={attempt.chainIndex === null
                    ? "The worker"
                    : `Worker ${String(attempt.chainIndex + 1)}`}
                />
              {/if}
              {#if attempt.steers.length > 0}
                <details class="fold">
                  <summary
                    ><IconAngleRight width="10" height="10" />
                    {attempt.steers.length === 1
                      ? "1 steer from the planner"
                      : `${String(attempt.steers.length)} steers from the planner`}</summary
                  >
                  <ul class="steers">
                    {#each attempt.steers as steer (steer.messageId)}
                      <li>
                        <span class="faint"
                          >{steer.roundNumber === null
                            ? "A round"
                            : `Round ${String(steer.roundNumber)}`} · main agent ·
                          <When at={steer.deliveredAt} /></span
                        >
                        <p class="body">{steer.message}</p>
                      </li>
                    {/each}
                  </ul>
                </details>
              {/if}
              {#if attempt.goalMessages.length > 0}
                <!-- Messages from goal-agent sessions (slice 6a), with the approval when critical. -->
                <ul class="steers goal-messages">
                  {#each attempt.goalMessages as message (message.messageId)}
                    <li>
                      <span class="quiet"
                        >Message from the goal agent (session {message.sessionTitle ??
                          message.goalSessionId}) · <When
                          at={message.deliveredAt}
                        />{message.critical
                          ? ` · critical, approved by you once${message.approvedAt === null ? "" : ` ${dayText(message.approvedAt)}`}`
                          : ""}</span
                      >
                      <p class="body">{message.message}</p>
                      {#if message.why.trim() !== ""}
                        <p class="quiet">Why: {message.why}</p>
                      {/if}
                    </li>
                  {/each}
                </ul>
              {/if}
              {#if attempt.criticalRequests.length > 0}
                <!-- Stop requests and critical messages that were not sent (slice 6a). -->
                <ul class="steers critical-requests">
                  {#each attempt.criticalRequests as request (request.actionId)}
                    <li>
                      <span class="quiet"
                        >{request.kind === "stop"
                          ? "Stop requested by the goal agent"
                          : request.state === "approved"
                            ? "Critical message from the goal agent, approved by you"
                            : "Critical message asked by the goal agent"} (session
                        {request.sessionTitle ?? request.goalSessionId}) · <When
                          at={request.requestedAt}
                        /> · {criticalOutcome(request)}</span
                      >
                      {#if request.message !== null}
                        <p class="body">{request.message}</p>
                      {/if}
                      <p class="quiet">
                        {request.kind === "stop" ? "Reason" : "Why"}: {request.why}
                      </p>
                    </li>
                  {/each}
                </ul>
              {/if}
            </div>
          </li>
        {/each}
      </ol>
    </section>
  {/if}

  {#if observations.length > 0}
    <!-- Each observation with the assets it tested and used (goal port G1). -->
    <section class="block">
      <h3>Observations</h3>
      <ol class="observations">
        {#each observations as observation (observation.observationId)}
          <li
            class="observation"
            id={`observation-${observation.observationId}`}
            tabindex="-1"
          >
            <div class="observation-head">
              <span class="mono">{observation.observationId}</span>
              <!-- An inconclusive outcome with why (findings loop F1), when it says. -->
              <span class="faint"
                >{withReason(
                  observation.outcome,
                  observation.inconclusiveReason,
                )}</span
              >
              <span class="faint">{attemptNumber(observation.attemptId)}</span>
              {#if observation.triage !== undefined}
                <!-- Where its triage stands (findings loop F4). -->
                <span
                  class={["triage-chip", observation.triage.status]}
                  data-triage-status={observation.triage.status}
                  >{observation.triage.status === "valid"
                    ? observation.triage.decidedBy === "operator"
                      ? "Triage · marked valid by you"
                      : "Triage · valid"
                    : `Triage pending${observation.triage.cause === null ? "" : ` · ${TRIAGE_CAUSE_LABELS[observation.triage.cause].toLowerCase()}`}`}</span
                >
                {#if observation.triage.contested !== undefined}
                  <!-- Its own attempt's result check was dismissed over a request it
                       cites (F5 review 1, L8 / M3): it stands, and is not settled. -->
                  <span class="triage-chip contested" data-contested
                    >Contested by its attempt's result check</span
                  >
                {/if}
              {/if}
            </div>
            {#if observation.triage?.contested !== undefined}
              <!-- Why, in the row itself (F5 review 2, N3): it was the chip's hover title
                   only, and a tablet has no hover. -->
              <p class="contested-why" data-contested-why>
                {contestedWhy(observation.triage.contested)}
              </p>
            {/if}
            <p class="claim">{observation.testedClaim}</p>
            {#if observation.resultLine !== null}
              <p class="result">
                <span class="quiet">Worker's result:</span>
                {observation.resultLine}
              </p>
            {/if}
            {#if (observation.requests ?? []).length > 0}
              <p class="result cited-requests">
                <span class="quiet">Cited requests:</span>
                <span class="mono"
                  >{(observation.requests ?? [])
                    .map(citedRequestWords)
                    .join(", ")}</span
                >
              </p>
            {/if}
            {#if observation.assets.length === 0}
              <p class="quiet">No assets linked.</p>
            {:else}
              <ul class="linked">
                {#each observation.assets as link (`${link.assetId}:${link.relation}`)}
                  <li>
                    <span class="faint">{link.relation}</span>
                    <span class="mono">{link.identity}</span>
                  </li>
                {/each}
              </ul>
            {/if}
          </li>
        {/each}
      </ol>
    </section>
  {/if}

  {#if intent.history.length > 0}
    <section class="block">
      <h3>History</h3>
      <ol class="history">
        {#each intent.history as line, index (index)}
          <li>
            <span
              class={["bullet", line.who === "planner" && "filled"]}
              aria-hidden="true"
            ></span>
            <span class="hwho"
              >{line.who === "you"
                ? "You"
                : line.who === "planner"
                  ? "Planner"
                  : line.who === "goal_agent"
                    ? "Goal agent"
                    : "Agent loop"}</span
            >
            <span class="what"
              >{historyText(line, app.harnesses)}
              <span class="faint"><When at={line.at} /></span></span
            >
          </li>
        {/each}
      </ol>
    </section>
  {/if}
</div>

<style>
  /* H4's expansion: on the deep background, indented under the question (44px). */
  .details {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 16px 14px 44px;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
  }
  p {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .faint {
    color: var(--text-faint);
  }
  .strong {
    color: var(--text-base);
  }
  .quiet {
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .generated {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .node-path {
    overflow-wrap: anywhere;
  }
  .box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 4px 0;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-base);
  }
  /* A side-quest (findings loop F8b): dashed like a proposal's own mark. */
  .box.side-quest {
    border-style: dashed;
  }
  .box.widen {
    color: var(--text-muted);
    font-size: 12px;
  }
  .box strong {
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
  }
  .box p {
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
  }
  .box.completed_positive {
    border-color: var(--state-border-success);
  }
  .box.completed_inconclusive {
    border-color: var(--state-border-warning);
  }
  h3 {
    margin: 0;
    padding: 10px 0 4px;
    color: var(--text-faint);
    font: 600 11px/16px var(--font-sans);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  ol,
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .suggested {
    margin-bottom: 4px;
  }

  /*
   * Workers: number · harness · model · thinking · where it came from. Where it came from
   * gives way first; the model and thinking keep one line each (L6).
   */
  .worker {
    display: grid;
    /*
     * The last cell keeps a width of its own (F5 review 1, N7). With `minmax(0, 1fr)` the
     * three cells before it took everything at tablet width with the rail open, the last
     * was 0 px wide, and its words — "the goal's default worker · not confirmed" —
     * stuck out of the row: the whole intent table scrolled sideways inside its box, by
     * 33 px for an exploration intent and 42 px for one whose state is longer.
     */
    grid-template-columns:
      20px minmax(0, 124px) minmax(0, 184px) minmax(0, 140px)
      minmax(96px, 1fr);
    align-items: center;
    gap: 12px;
    min-height: 30px;
    border-top: 1px solid var(--border-muted);
  }
  .number {
    color: var(--text-faint);
  }
  .harness {
    color: var(--text-base);
  }
  .definition {
    display: block;
    color: var(--text-muted);
    font-size: 11px;
  }
  .model-cell {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .model {
    overflow: hidden;
    color: var(--text-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .planned {
    overflow: hidden;
    color: var(--text-faint);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .definition-ran {
    color: var(--text-base);
  }
  .thinking {
    overflow: hidden;
    color: var(--text-faint);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* It wraps inside its cell rather than being cut: the state is the part that matters. */
  .from-cell {
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--text-faint);
  }
  .worker.next .state {
    color: var(--text-base);
  }

  /* Attempts: a 36px row each, what it carries indented under it (84px). */
  .attempt:focus-visible {
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
    border-radius: 4px;
  }
  .attempt-row {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 36px;
    border-top: 1px solid var(--border-muted);
  }
  .label {
    flex: none;
    width: 72px;
    color: var(--text-muted);
    white-space: nowrap;
  }
  .live .label,
  .live .who {
    color: var(--text-base);
  }
  .chip-cell {
    display: inline-flex;
    flex: none;
    width: 150px;
    min-width: 0;
  }
  /* A parked worker's chip says who has its report (findings loop F6c): its words are
     longer than the column every other chip fits, so this one cell takes its own width
     and is never cut — the worker and pill beside it give way. */
  .chip-cell.wide {
    flex: none;
    width: auto;
  }
  /*
   * Why an Inconclusive attempt is inconclusive (findings loop F1). It shrinks, but its
   * basis is its own width where the worker cell's is zero: the worker and pill give way
   * first, and the reason is cut only once they are gone.
   */
  .why {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    color: var(--text-base);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .who {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .time {
    flex: none;
    width: 56px;
    color: var(--text-faint);
    font-size: 11px;
    text-align: right;
  }
  .menu-gap {
    flex: none;
    width: 28px;
  }
  .transcript-link {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 5px;
    color: var(--text-muted);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
  }
  .transcript-link:hover {
    color: var(--text-base);
  }
  .attempt-row :global(.attempt-menu) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    width: 28px;
    height: 28px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: none;
    color: var(--icon-muted);
    cursor: pointer;
  }
  .attempt-row :global(.attempt-menu:hover),
  .attempt-row :global(.attempt-menu[aria-expanded="true"]) {
    border-color: var(--border-strong);
    background: var(--bg-layer-02);
  }
  .under {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0 0 8px 84px;
  }
  .under:empty {
    display: none;
  }
  .folder {
    overflow-wrap: anywhere;
  }
  .fold summary {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--text-base);
    font: 500 12px/16px var(--font-sans);
    cursor: pointer;
    list-style: none;
  }
  .fold summary::-webkit-details-marker {
    display: none;
  }
  .fold summary :global(svg) {
    color: var(--icon-muted);
    transition: transform 120ms ease;
  }
  .fold[open] summary :global(svg) {
    transform: rotate(90deg);
  }
  .fold summary .faint {
    font-weight: 400;
  }
  .fold[open],
  .fold.boxed {
    max-width: 700px;
    padding: 10px 12px;
    border: 1px solid var(--border-base);
    border-radius: 6px;
    background: var(--bg-base);
  }
  .fold.boxed {
    max-width: none;
  }
  /* A positive's triage, beside an attempt's chip and an observation's id (F4). */
  .triage-chip {
    flex: 0 0 auto;
    padding: 0 7px;
    border: 1px dashed var(--border-base);
    border-radius: 9px;
    color: var(--text-muted);
    font: 400 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .triage-chip.pending {
    border: 1px solid var(--state-border-warning);
    color: var(--state-fg-warning);
  }
  .triage-chip.valid {
    border-style: solid;
  }
  .triage-chip.contested {
    border: 1px solid var(--state-border-warning);
    color: var(--state-fg-warning);
  }
  .contested-why {
    margin-top: 4px;
    color: var(--state-fg-warning);
    font: 400 12px/18px var(--font-sans);
    text-wrap: pretty;
    overflow-wrap: anywhere;
  }
  .triage-pending {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .body {
    margin-top: 6px;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
    white-space: pre-wrap;
    text-wrap: pretty;
  }
  .steers {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 6px;
  }
  .uncertain-calls ul {
    margin: 2px 0 0;
    padding-left: 16px;
    list-style: disc;
  }

  .observations {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .observation {
    padding-top: 6px;
    border-top: 1px solid var(--border-muted);
  }
  .observation-head {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }
  .claim {
    margin: 2px 0;
    color: var(--text-base);
  }
  .linked {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .linked li {
    display: flex;
    gap: 8px;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  /* History: a walking timeline, the planner's steps filled. */
  .history li {
    display: flex;
    gap: 12px;
    padding: 3px 0;
    font: 400 12px/18px var(--font-sans);
  }
  .bullet {
    flex: none;
    box-sizing: border-box;
    width: 8px;
    height: 8px;
    margin-top: 5px;
    border: 1.5px solid var(--border-strong);
    border-radius: 50%;
  }
  .bullet.filled {
    border: 0;
    background: var(--text-base);
  }
  .hwho {
    flex: none;
    width: 210px;
    color: var(--text-base);
  }
  .what {
    flex: 1;
    /* A line that names a report or an attempt holds an id with no place to break. */
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--text-muted);
    text-wrap: pretty;
  }
  /* An unknown outcome (M1): a fact the operator acts on. Other verdicts stay quiet. */
  .recovery-line[data-recovery="uncertain"] {
    color: var(--state-fg-warning);
  }
  /* H4d2: the closure's head with its mark, and Reopen inside the box. */
  .box-head {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .box-actions {
    display: flex;
    margin-top: 4px;
  }
  /*
   * Tablet width (L6): the fixed columns of an attempt row give the worker's pill room
   * before it has to be cut; what is cut is whole on hover. The chip's column keeps room for
   * its longest fixed label, "? Outcome unknown" (127 px) and "No result recorded" (fix 2,
   * L2): the pill is what gives way.
   */
  /* The reason's line under the row: only where the row has no room for its cell. */
  .why-line {
    display: none;
  }
  @container (max-width: 820px) {
    .attempt:not(.cited) .why {
      display: none;
    }
    .why-line {
      display: block;
    }
    .label {
      width: 68px;
    }
    .chip-cell {
      width: 134px;
    }
    .chip-cell.wide {
      width: auto;
    }
    .time {
      width: 44px;
    }
  }
</style>
