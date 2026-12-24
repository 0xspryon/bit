<script lang="ts">
  /**
   * Where a finding came from (A14 P1, P8). Left, its finding intent: the goal, when it was
   * created, how it stands, its attempts, what its own workers observed and the requests the
   * revision rests on. Right, the exploration intents it was built on, each with what was
   * observed under it: possibly another goal's, possibly an ended goal's. Nothing is left
   * out silently: a long list folds and says how much, and an observation the revision names
   * or one that is contested is never in the fold.
   */
  import {
    findingContestedRequestWords,
    findingContestedRequests,
    type FindingBuiltOnView,
    type FindingDetailView,
    type FindingObservationView,
    type FindingProofFileView,
    type IntentStatus,
  } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { dayText, onDay } from "../dates";
  import { attemptOutcome, contestedLine, namedFrom } from "../findingsText";
  import {
    anchorShort,
    durationText,
    intentStatusLabel,
    statusLabel,
    type AttemptChipKind,
  } from "../goalFormat";
  import { IconExternal, IconWarning } from "../icons";
  import type { Place } from "../place";
  import AttemptChip from "./AttemptChip.svelte";
  import FindingCitation from "./FindingCitation.svelte";
  import FindingSection from "./FindingSection.svelte";
  import FindingText from "./FindingText.svelte";
  import PlaceLink from "./PlaceLink.svelte";
  import When from "./When.svelte";

  let {
    app,
    page,
    proofs,
  }: {
    app: App;
    page: FindingDetailView;
    proofs: ReadonlyMap<string, FindingProofFileView>;
  } = $props();

  /** How many of an intent's observations show before the rest fold. */
  const OBSERVATIONS_SHOWN = 5;

  const findings = $derived(app.findings);
  const intent = $derived(page.intent);
  const named = $derived(
    new Set(page.observations.map((each) => each.observationId)),
  );
  const own = $derived(
    page.observations.filter((each) => each.intentId === intent.intentId),
  );
  /** The shown revision's requests a contested observation's dismissed check was over. */
  const contestedRequests = $derived(
    findingContestedRequests(page.shown.evidenceIds, page.observations),
  );
  /** Intents whose folded observations are shown. */
  let unfolded = $state<readonly string[]>([]);

  const goalPlace = (goalId: string): Place => ({
    kind: "goal",
    targetId: app.viewTargetId,
    goalId,
    tab: "overview",
  });
  const intentPlace = (
    goalId: string,
    intentId: string,
    observation?: string,
  ): Place => ({
    kind: "goal",
    targetId: app.viewTargetId,
    goalId,
    tab: "intents",
    intent: intentId,
    ...(observation === undefined ? {} : { observation }),
  });
  const attemptPlace = (attemptId: string): Place => ({
    kind: "attempt",
    targetId: app.viewTargetId,
    attemptId,
    goalId: intent.goalId,
    intentId: intent.intentId,
  });

  const STATUS_KINDS: Partial<Record<string, AttemptChipKind>> = {
    completed_positive: "positive",
    completed_negative: "negative",
    completed_inconclusive: "inconclusive",
    claimed: "running",
  };
  const statusWords = (status: string): string =>
    intentStatusLabel(status as IntentStatus) ?? status;

  /** Why a card is there: linked by the finding intent, or brought in by an update. */
  const reason = (each: FindingBuiltOnView): string => {
    if (each.linked) return "linked by the finding intent";
    const from = each.observations
      .map((one) => namedFrom(page.history, one.observationId))
      .filter((revision) => revision !== undefined);
    return from.length === 0
      ? "named by this revision"
      : `linked at revision ${String(Math.min(...from))}`;
  };
  const shownOf = (
    each: FindingBuiltOnView,
  ): readonly FindingObservationView[] =>
    unfolded.includes(each.intentId)
      ? each.observations
      : each.observations.filter(
          (one, index) =>
            index < OBSERVATIONS_SHOWN ||
            named.has(one.observationId) ||
            one.contested !== undefined,
        );
</script>

{#snippet ended(at: number)}
  <span class="ended" data-part="goal-ended"
    ><span class="ring" aria-hidden="true"></span>Goal ended {dayText(at)}</span
  >
{/snippet}

{#snippet observationRow(observation: FindingObservationView, inCard: boolean)}
  <li data-observation={observation.observationId}>
    <span class="obs mono"
      ><PlaceLink
        {app}
        title={observation.observationId}
        place={intentPlace(
          observation.goalId,
          observation.intentId,
          observation.observationId,
        )}>{anchorShort(observation.observationId)}</PlaceLink
      ></span
    >
    <span class="line">
      <FindingText {findings} text={observation.line} {proofs} ids={[]} />
      <span class="faint kept"
        >· {observation.outcome}{#if inCard && named.has(observation.observationId)}{` · the finding rests on it`}{/if}</span
      >
      {#if observation.contested !== undefined}
        <span class="contested" data-part="contested"
          ><IconWarning width="11" height="11" aria-hidden="true" /><span
            >{contestedLine(observation.contested)}</span
          ></span
        >
      {/if}
    </span>
  </li>
{/snippet}

<FindingSection title="Where it came from" gap={10}>
  <div class="cols">
    <div class="col" data-part="finding-intent">
      <span class="label">Finding intent</span>
      <div class="intent">
        <p class="question" title={intent.question}>{intent.question}</p>
        <p class="meta">
          <PlaceLink {app} place={goalPlace(intent.goalId)} cls="goal"
            >{page.finding.sourceGoal.title}</PlaceLink
          >
          {#if intent.goalEndedAt !== null}{@render ended(
              intent.goalEndedAt,
            )}{/if}
          <span aria-hidden="true">·</span>
          <span>created <When at={intent.createdAt} /></span>
          <span aria-hidden="true">·</span>
          <AttemptChip
            label={statusWords(intent.status)}
            kind={STATUS_KINDS[intent.status] ?? "none"}
          />
          <span aria-hidden="true">·</span>
          <PlaceLink
            {app}
            place={intentPlace(intent.goalId, intent.intentId)}
            label="Open the finding intent">Open intent</PlaceLink
          >
        </p>
      </div>

      <div class="group">
        <span class="label">Attempts</span>
        {#if page.attempts.length === 0}
          <p class="none">None.</p>
        {:else}
          <ul class="attempts">
            {#each page.attempts as attempt (attempt.attemptId)}
              {@const outcome = attemptOutcome(attempt)}
              <li data-attempt={attempt.attemptId}>
                <span class="number">Attempt {attempt.number}</span>
                <span class="chip"
                  ><AttemptChip
                    label={outcome.label}
                    kind={outcome.kind}
                  /></span
                >
                <span class="who"
                  ><span class="worker" title={attempt.worker}
                    >{attempt.worker}</span
                  >{#if attempt.attemptId === page.finding.sourceAttemptId}{" "}<span
                      class="confirmed">confirmed it</span
                    >{/if}</span
                >
                <span class="took"
                  >{attempt.endedAt === null
                    ? ""
                    : durationText(attempt.startedAt, attempt.endedAt)}</span
                >
                <span class="transcript"
                  ><PlaceLink
                    {app}
                    place={attemptPlace(attempt.attemptId)}
                    label="Transcript of Attempt {attempt.number}"
                    >Transcript</PlaceLink
                  >
                  <IconExternal
                    width="11"
                    height="11"
                    aria-hidden="true"
                  /></span
                >
              </li>
            {/each}
          </ul>
        {/if}
      </div>

      <div class="group">
        <span class="label">Observations</span>
        {#if own.length === 0}
          <p class="none">
            {page.observations.length === 0
              ? "None recorded on this target under these ids."
              : "None of its own: the finding rests on the intents beside it."}
          </p>
        {:else}
          <ul class="observations">
            {#each own as observation (observation.observationId)}
              {@render observationRow(observation, false)}
            {/each}
          </ul>
        {/if}
      </div>

      <div class="group" data-part="requests">
        <span class="label">Requests</span>
        {#if page.shown.evidenceIds.length === 0}
          <p class="none">None.</p>
        {:else}
          <p class="requests mono">
            {#each page.shown.evidenceIds as id, index (id)}{@const file =
                proofs.get(id)}{index === 0
                ? ""
                : " · "}{#if file === undefined}{id}{:else}<FindingCitation
                  {findings}
                  {file}
                  text={id}
                />{/if}{/each}
          </p>
        {/if}
        {#if contestedRequests.size > 0}
          <ul class="contested-requests">
            {#each [...contestedRequests] as [id, mark] (id)}
              <li data-contested-request={id}>
                <span class="contested" data-part="contested"
                  ><IconWarning
                    width="11"
                    height="11"
                    aria-hidden="true"
                  /><span
                    ><span class="mono">{id}</span
                    >{`, cited by ${anchorShort(mark.observationId)}: ${findingContestedRequestWords(anchorShort(mark.observationId))}`}</span
                  ></span
                >
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    </div>

    <div class="col" data-part="built-on">
      <span class="label"
        >{page.builtOn.every((each) => each.linked)
          ? "Linked exploration intents · what suggested the claim"
          : "Intents it builds on"}</span
      >
      {#if page.builtOn.length === 0}
        <p class="none">
          None: the finding intent was linked to no exploration intent.
        </p>
      {/if}
      {#each page.builtOn as each, index (each.intentId)}
        {@const rows = shownOf(each)}
        {@const folded = each.observations.length - rows.length}
        {@const elsewhere =
          each.goalId !== intent.goalId ? each.goalEndedAt : null}
        <article
          class={["card", elsewhere !== null && "ended-goal"]}
          data-built-on={each.intentId}
        >
          <div class="intent">
            <p class="question" title={each.question}>{each.question}</p>
            <p class="meta">
              <PlaceLink {app} place={goalPlace(each.goalId)} cls="goal"
                >{each.goalTitle}</PlaceLink
              >
              {#if each.goalEndedAt !== null}{@render ended(
                  each.goalEndedAt,
                )}{/if}
              <span aria-hidden="true">·</span>
              <span>{statusWords(each.status).toLowerCase()}</span>
              <span aria-hidden="true">·</span>
              <span>{reason(each)}</span>
              <span aria-hidden="true">·</span>
              <PlaceLink
                {app}
                place={intentPlace(each.goalId, each.intentId)}
                label="Open the intent: {each.question}">Open intent</PlaceLink
              >
            </p>
          </div>
          {#if each.observations.length === 0}
            <p class="none">It recorded no observation.</p>
          {:else}
            <ul class="observations">
              {#each rows as observation (observation.observationId)}
                {@render observationRow(observation, true)}
              {/each}
            </ul>
            {#if folded > 0}
              <button
                type="button"
                class="more"
                onclick={() => (unfolded = [...unfolded, each.intentId])}
                >Show {folded} more {folded === 1
                  ? "observation"
                  : "observations"}</button
              >
            {/if}
          {/if}
          <!-- Once for a goal, on its last card. -->
          {#if elsewhere !== null && !page.builtOn
              .slice(index + 1)
              .some((later) => later.goalId === each.goalId)}
            <p class="aside" data-part="ended-goal-note">
              This goal ended {onDay(elsewhere)}{dayText(elsewhere)} ({statusLabel(
                each.goalStatus,
              ).toLowerCase()}). Its intents and observations stay readable here
              and on its goal page; nothing new is added to them, and the
              finding does not depend on the goal still running.
            </p>
          {/if}
        </article>
      {/each}
    </div>
  </div>
</FindingSection>

<style>
  .cols {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 24px 40px;
    align-items: start;
  }
  @container (max-width: 860px) {
    .cols {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .col {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .label {
    color: var(--text-faint);
    font: 500 10px/14px var(--font-sans);
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }
  .intent {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  p {
    margin: 0;
  }
  /* A planner's question can be a page of instructions: its intent's page holds it whole. */
  .question {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 6;
    line-clamp: 6;
    color: var(--text-base);
    font: 400 13px/19px var(--font-mono);
    text-wrap: pretty;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  .meta :global(a) {
    color: var(--text-muted);
  }
  .meta :global(a.goal) {
    text-decoration-color: transparent;
  }
  .meta :global(a:hover) {
    color: var(--text-base);
    text-decoration-color: currentColor;
  }
  .ended {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    box-sizing: border-box;
    height: 18px;
    padding: 0 7px;
    border: 1px solid var(--border-base);
    border-radius: 9px;
    color: var(--text-muted);
    font: 500 11px/16px var(--font-sans);
    white-space: nowrap;
  }
  .ring {
    box-sizing: border-box;
    width: 6px;
    height: 6px;
    border: 1px solid var(--icon-muted);
    border-radius: 50%;
  }
  .group {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-top: 6px;
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .attempts li {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 36px;
    border-top: 1px solid var(--border-muted);
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .number {
    flex: none;
    width: 72px;
    font: 400 12px/18px var(--font-mono);
  }
  .chip {
    display: flex;
    flex: none;
    width: 112px;
  }
  /* The mark goes under a name it does not fit beside: which model it was is what is read. */
  .who {
    display: flex;
    flex: 1;
    flex-wrap: wrap;
    gap: 0 12px;
    min-width: 0;
    padding: 4px 0;
  }
  .worker {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .confirmed {
    flex: none;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-sans);
  }
  .took {
    flex: none;
    min-width: 44px;
    color: var(--text-faint);
    font: 400 11px/16px var(--font-mono);
    text-align: right;
  }
  .transcript {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 6px;
  }
  .transcript :global(svg) {
    color: var(--icon-muted);
  }
  .observations li {
    display: grid;
    grid-template-columns: 80px minmax(0, 1fr);
    gap: 10px;
    padding: 5px 0;
    color: var(--text-muted);
    font: 400 12px/18px var(--font-sans);
  }
  .obs {
    color: var(--text-base);
  }
  .line {
    min-width: 0;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .faint {
    color: var(--text-faint);
  }
  .kept {
    display: inline-block;
  }
  .contested {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    margin-top: 4px;
    color: var(--state-fg-warning);
    font: 400 12px/18px var(--font-sans);
  }
  .contested :global(svg) {
    flex: none;
    margin-top: 4px;
  }
  .requests {
    color: var(--text-muted);
    font-size: 12px;
    line-height: 20px;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px 14px;
    border: 1px solid var(--border-base);
    border-radius: var(--radius-lg);
  }
  .card.ended-goal {
    border-color: var(--border-strong);
    background: var(--bg-layer-01);
  }
  .none {
    color: var(--text-faint);
    font: 400 12px/18px var(--font-sans);
  }
  .aside {
    color: var(--text-faint);
    font: 400 12px/18px var(--font-sans);
  }
  .more {
    align-self: flex-start;
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-muted);
    font: 400 12px/16px var(--font-sans);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 2px;
    cursor: pointer;
  }
  .more:hover {
    color: var(--text-base);
  }
  .more:focus-visible {
    outline: 1px solid var(--border-focus);
    outline-offset: 2px;
  }
</style>
