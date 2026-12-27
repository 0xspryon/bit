<script lang="ts" module>
  import type { PlanRoundView, WaitingDecisionView } from "@bit/contracts";

  /** Whether a round has anything to say in its details; without, Details is not offered. */
  export const hasRoundDetails = (
    round: PlanRoundView,
    /** What was decided for the operator on this goal (round yolo1). */
    decisions: readonly WaitingDecisionView[] = [],
  ): boolean =>
    decisions.some((each) => each.roundId === round.roundId) ||
    (round.dispositionRationale ?? "") !== "" ||
    round.pauseConstraintId !== undefined ||
    round.notes.length > 0 ||
    round.steers.length > 0;
</script>

<script lang="ts">
  /**
   * What the first line over a planner round leaves out (A25 S4): why it ended this way in
   * full, the constraint that asked for its pause, the notes it took and what became of them,
   * and the messages the goal agent queued for its main agent. In YOLO mode also what it
   * decided for the operator (round yolo1); Overview's list has the reasons and what
   * overrules each. Only the lines that apply.
   */
  import { steerNotDeliveredWords } from "@bit/contracts";

  import type { App } from "../app.svelte";
  import { carriedLine, notesCarried } from "../plannerChannels";
  import { constraintRef } from "../refText";
  import { deciderWords, decisionWords, overruledWords } from "../yoloText";
  import LinkedText from "./LinkedText.svelte";
  import PlaceLink from "./PlaceLink.svelte";
  import When from "./When.svelte";

  let { app, round }: { app: App; round: PlanRoundView } = $props();

  let settled = $derived(round.status !== "running");
  let constraint = $derived.by(() => {
    const id = round.pauseConstraintId;
    if (id === undefined) return undefined;
    const found = constraintRef(app, id);
    const held = app.openGoalView?.pausedByPlanner?.constraint;
    return {
      place: found?.place,
      rule:
        found?.rule ??
        round.pauseConstraintRule ??
        (held?.constraintId === id ? held.rule : undefined) ??
        "constraint",
    };
  });
  let decided = $derived(
    app.yolo.decisions
      .filter((each) => each.roundId === round.roundId)
      .toReversed(),
  );
  const noteText = (number: number): string | undefined =>
    app.plannerNote(number)?.view.text;
</script>

<dl>
  {#if (round.dispositionRationale ?? "") !== ""}
    <dt>Why it ended this way</dt>
    <dd class="rationale">
      <LinkedText
        {app}
        text={round.dispositionRationale ?? ""}
        goalId={round.goalId}
      />
    </dd>
  {/if}
  {#if constraint !== undefined}
    <dt>Constraint</dt>
    <dd data-part="round-constraint">
      {#if constraint.place === undefined}{constraint.rule}{:else}<PlaceLink
          {app}
          place={constraint.place}>{constraint.rule}</PlaceLink
        >{/if}
    </dd>
  {/if}
  {#if decided.length > 0}
    <dt id="round-decided">Decided for you</dt>
    <dd data-part="round-decided">
      <ul aria-labelledby="round-decided">
        {#each decided as each (each.decisionId)}
          <li>
            {decisionWords(each)}: {each.about}
            <span class="after"
              >{deciderWords(each)}{each.overruledAt === null
                ? ""
                : ` · ${overruledWords(each).toLowerCase()}`}</span
            >
          </li>
        {/each}
      </ul>
      <PlaceLink
        {app}
        place={{
          kind: "goal",
          targetId: app.viewTargetId,
          goalId: round.goalId,
          tab: "overview",
        }}>Why, and what overrules each, on Overview</PlaceLink
      >
    </dd>
  {/if}
  {#if round.notes.length > 0}
    <dt>Notes it took</dt>
    <dd>
      <ul class="round-notes">
        {#each round.notes as note (note.noteId)}
          {@const text = noteText(note.number)}
          {@const name = `Note #${String(note.number)}${text === undefined ? "" : `: ${text}`}`}
          <li>
            <button
              type="button"
              class="note-link"
              aria-label={name}
              title="{name} · on Overview"
              onclick={() => app.showPlannerNote(note.number)}
              >#{note.number}</button
            >
            {#if text !== undefined}“{text}”{/if}
            <span class="after"
              >{note.resolvedHere
                ? "Resolved in this round."
                : settled
                  ? carriedLine(notesCarried([note], settled))
                  : "Not resolved yet."}</span
            >
          </li>
        {/each}
      </ul>
    </dd>
  {/if}
  {#if round.steers.length > 0}
    <dt id="round-messages">Messages to the main agent</dt>
    <dd>
      <ul aria-labelledby="round-messages">
        {#each round.steers as steer (steer.messageId)}
          <li>
            “{steer.directive}”
            <span class="when"><When at={steer.queuedAt} /></span>
            <span class="after"
              >{#if steer.state === "queued"}Waiting for the main agent; it is
                delivered only if the round gets that far.{:else if steer.state === "delivered"}The
                main agent took it.{:else if steer.reason !== null}Not
                delivered: {steerNotDeliveredWords(steer.reason)}. It was not
                moved to a later round; ask the goal agent to send it again if
                it still matters.{:else}Not delivered.{/if}</span
            >
          </li>
        {/each}
      </ul>
    </dd>
  {/if}
</dl>

<style>
  dl {
    display: grid;
    grid-template-columns: 172px minmax(0, 1fr);
    gap: 12px 16px;
    max-width: 960px;
    margin: 0;
  }
  dt {
    color: var(--text-muted);
    font: 400 12px/20px var(--font-sans);
  }
  dd {
    margin: 0;
    color: var(--text-base);
    font: 400 13px/20px var(--font-sans);
    text-wrap: pretty;
    overflow-wrap: anywhere;
  }
  .rationale {
    white-space: pre-wrap;
  }
  ul {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .after {
    display: block;
    color: var(--text-muted);
  }
  .when {
    color: var(--text-muted);
    font-size: 12px;
  }
  .note-link {
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-base);
    font: 600 12px/20px var(--font-mono);
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    text-underline-offset: 3px;
    cursor: pointer;
  }
  .note-link:focus-visible {
    border-radius: 2px;
    outline: 2px solid var(--border-focus);
    outline-offset: 1px;
  }
</style>
